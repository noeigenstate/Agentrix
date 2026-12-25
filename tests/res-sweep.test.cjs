'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createRoleArtifacts, stampRoleArtifacts, sweepRoleArtifacts, RETENTION } = require('../integration/role-artifacts.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const {
  START_DELAY_MS, IDLE_RETRY_MS, MAX_IDLE_WAIT_MS, CONTINUE_DELAY_MS, SWEEP_INTERVAL_MS,
  sessionsIdle, createRoleSweep, startRoleSweep,
} = require('../electron/app/role-sweep.cjs');
const { started, ended } = require('./helpers/dispatch-events.cjs');

async function tempFixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agx-res-sweep-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'temp');
  await fs.mkdir(root, { mode: 0o700 });
  const bootstrap = path.join(dir, 'boot.json');
  await fs.writeFile(bootstrap, '{}', { mode: 0o600 });
  await fs.writeFile(bootstrap + '.mode', 'conductor\n', { mode: 0o600 });
  await fs.writeFile(bootstrap + '.seats', JSON.stringify({ developer: { model: 'opus', effort: 'high' } }), { mode: 0o600 });
  return { dir, root, env: { AGENTRIX_BOOTSTRAP: bootstrap } };
}

function makeClock(initial) {
  let current = initial, nextId = 0;
  const timers = new Map();
  return {
    now: () => current,
    advance: ms => { current += ms; },
    pending: () => [...timers.values()],
    setTimer(fn, ms) {
      const id = ++nextId;
      const entry = { id, fn, at: current + ms, delay: ms, unrefed: false };
      timers.set(id, entry);
      return { id, unref() { entry.unrefed = true; } };
    },
    clearTimer(handle) { if (handle) timers.delete(handle.id); },
    async fireNext() {
      const next = [...timers.values()].sort((a, b) => a.at - b.at)[0];
      assert.ok(next, 'expected a scheduled timer');
      timers.delete(next.id);
      current = Math.max(current, next.at);
      await next.fn();
      return next;
    },
  };
}

function countOpendirs(t, root) {
  let walks = 0;
  const real = fs.opendir;
  t.mock.method(fs, 'opendir', async function (target, ...rest) {
    if (path.resolve(String(target)) === root) walks++;
    return real.call(this, target, ...rest);
  });
  return () => walks;
}

function makeFakeEngine() {
  let runSeq = 0;
  return async (args, { onEvent }) => {
    if (args.includes('--detach')) onEvent(started(`run-${++runSeq}`, 'claude'));
    else onEvent(ended(args[1], 'exit', { agent: 'claude' }));
  };
}

async function runRound(clock, maxSteps = 20) {
  const delays = [];
  for (let i = 0; i < maxSteps; i++) {
    const fired = await clock.fireNext();
    delays.push(fired.delay);
    if (clock.pending()[0]?.delay === SWEEP_INTERVAL_MS) return delays;
  }
  assert.fail(`round did not finish within ${maxSteps} steps (delays: ${delays.join(', ')})`);
}

for (const count of [1, 4, 8]) test(`local desktop + ${count} tool server(s) sweep nothing from servers and once when idle then daily`, async t => {
  const { dir, root, env } = await tempFixture(t);
  const clock = makeClock(RETENTION * 3);
  const walks = countOpendirs(t, root);
  const expired = await createRoleArtifacts(root);
  await stampRoleArtifacts(expired, 'ended', clock.now() - RETENTION);

  const fakeEngine = makeFakeEngine();
  const servers = Array.from({ length: count }, () =>
    createRoleTools({ env, cwd: dir, tempRoot: root, cleanup: true, ssh: false, now: clock.now, engine: fakeEngine }));
  for (const { tools } of servers) {
    const { id } = await tools.start_role({ seat: 'developer', title: 'Check', brief: 'Inspect', readOnly: true });
    await tools.role_result({ id });
  }
  assert.equal(walks(), 0, `N=${count}: local tool servers do zero temp walks`);

  const sessions = new Map([['p1', { codexActivity: 'working' }]]);
  const sweeper = createRoleSweep({
    sweep: sweepRoleArtifacts, sessions, tempRoot: root, env: {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  t.after(() => sweeper.dispose());
  sweeper.start();
  assert.equal(clock.pending().length, 1);
  assert.equal(clock.pending()[0].delay, START_DELAY_MS);
  assert.equal(clock.pending()[0].unrefed, true);
  assert.equal(walks(), 0);

  await clock.fireNext();
  assert.equal(walks(), 0, 'busy desktop defers sweep');
  assert.equal(clock.pending()[0].delay, IDLE_RETRY_MS);

  sessions.get('p1').codexActivity = 'complete';
  await clock.fireNext();
  assert.equal(walks(), 1, `N=${count}: exactly 1 sweep when idle`);
  assert.equal(await fs.lstat(expired.folder).then(() => true, () => false), false, 'expired folder removed');
  assert.equal((await fs.readdir(root)).some(name => name.startsWith('.agentrix-role-sweep')), false, 'no stamp file');
  assert.equal(clock.pending()[0].delay, SWEEP_INTERVAL_MS);

  clock.advance(SWEEP_INTERVAL_MS - 1);
  await sweeper.runNow();
  assert.equal(walks(), 1, 'does not sweep again before one full day');

  clock.advance(1);
  await sweeper.runNow();
  assert.equal(walks(), 2, 'sweeps again after one full day');
});

test('one desktop round removes 200 read folders above the limit in short pauses and stops below the cap', async t => {
  const { root } = await tempFixture(t);
  const clock = makeClock(RETENTION * 3);
  const walks = countOpendirs(t, root);
  const keep = 5, excess = 200;
  const roles = await Promise.all(Array.from({ length: keep + excess }, () => createRoleArtifacts(root)));
  await Promise.all(roles.map(async (role, i) => {
    await stampRoleArtifacts(role, 'ended', clock.now() - 10_000 + i);
    await stampRoleArtifacts(role, 'read');
  }));

  const removed = [];
  const sweeper = createRoleSweep({
    sweep: (dir, opts) => sweepRoleArtifacts(dir, { ...opts, maxFolders: keep }),
    tempRoot: root, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    onRemoved: folder => removed.push(path.basename(folder)),
  });
  t.after(() => sweeper.dispose());
  sweeper.start();

  const delays = await runRound(clock);
  assert.equal(removed.length, excess);
  assert.equal(walks(), 7, '200 removals at 32 per step take 7 sweeps (6 full + 1 tail)');
  assert.deepEqual(delays, [START_DELAY_MS, ...Array(6).fill(CONTINUE_DELAY_MS)]);
  const expectedKept = roles.slice(excess).map(role => path.basename(role.folder)).sort();
  assert.deepEqual((await fs.readdir(root)).sort(), expectedKept);
  assert.equal(clock.pending()[0].delay, SWEEP_INTERVAL_MS);
});

test('a locked folder ends the round instead of looping forever', async t => {
  const { root } = await tempFixture(t);
  const clock = makeClock(RETENTION * 3);
  const walks = countOpendirs(t, root);
  const roles = await Promise.all(Array.from({ length: 35 }, () => createRoleArtifacts(root)));
  await Promise.all(roles.map(async (role, i) => {
    await fs.writeFile(path.join(role.folder, 'answer.md'), 'answer', { mode: 0o600 });
    await stampRoleArtifacts(role, 'ended', clock.now() - RETENTION - 1000 + i);
  }));
  const locked = roles[0].folder;
  const remove = async (file, opts) => {
    if (path.dirname(file) === locked) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    await fs.rm(file, opts);
  };

  const sweeper = createRoleSweep({
    sweep: (dir, opts) => sweepRoleArtifacts(dir, { ...opts, remove }),
    tempRoot: root, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  t.after(() => sweeper.dispose());
  sweeper.start();

  const delays = await runRound(clock);
  assert.equal(walks(), 2, 'batch 1 removes 32 (skipping locked), batch 2 removes 2 and ends the round');
  assert.deepEqual(delays, [START_DELAY_MS, CONTINUE_DELAY_MS]);
  assert.deepEqual(await fs.readdir(root), [path.basename(locked)]);
  assert.equal(clock.pending()[0].delay, SWEEP_INTERVAL_MS);

  // Even when every candidate in a round is locked, the round ends after 1 sweep.
  const { root: allLockedRoot } = await tempFixture(t);
  const lockedMany = await Promise.all(Array.from({ length: 35 }, () => createRoleArtifacts(allLockedRoot)));
  await Promise.all(lockedMany.map(async (role, i) => {
    await fs.writeFile(path.join(role.folder, 'answer.md'), 'answer', { mode: 0o600 });
    await stampRoleArtifacts(role, 'ended', clock.now() - RETENTION - 1000 + i);
  }));
  const clock2 = makeClock(RETENTION * 3);
  const walks2 = countOpendirs(t, allLockedRoot);
  const sweeper2 = createRoleSweep({
    sweep: (dir, opts) => sweepRoleArtifacts(dir, { ...opts, remove: async () => { throw Object.assign(new Error('locked'), { code: 'EBUSY' }); } }),
    tempRoot: allLockedRoot, env: {}, now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer,
  });
  t.after(() => sweeper2.dispose());
  sweeper2.start();
  const delays2 = await runRound(clock2);
  assert.equal(walks2(), 1);
  assert.deepEqual(delays2, [START_DELAY_MS]);
  assert.equal((await fs.readdir(allLockedRoot)).length, 35);
});

test('busy for an hour sweeps once anyway and then waits a day', async t => {
  const { root } = await tempFixture(t);
  const startAt = RETENTION * 3;
  const clock = makeClock(startAt);
  const walks = countOpendirs(t, root);
  const expired = await createRoleArtifacts(root);
  await stampRoleArtifacts(expired, 'ended', startAt - RETENTION);

  const sessions = new Map([['p1', { nativeState: 'running' }]]);
  const sweeper = createRoleSweep({
    sweep: sweepRoleArtifacts, sessions, tempRoot: root, env: {},
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  t.after(() => sweeper.dispose());
  sweeper.start();

  // First check at startDelayMs finds busy; retries for one full hour without sweeping.
  const deadline = startAt + START_DELAY_MS + MAX_IDLE_WAIT_MS;
  while (clock.now() < deadline) {
    await clock.fireNext();
    if (clock.now() < deadline) assert.equal(walks(), 0, `still waiting while busy at +${clock.now() - startAt}ms`);
  }
  assert.equal(clock.now(), deadline);
  assert.equal(walks(), 1, 'sweeps once after one hour of busy waiting');
  assert.deepEqual(await fs.readdir(root), []);
  assert.equal(clock.pending()[0].delay, SWEEP_INTERVAL_MS);

  // Still busy right after: does not sweep again until the next day.
  clock.advance(IDLE_RETRY_MS);
  await sweeper.runNow();
  assert.equal(walks(), 1);
});

test('foreign entries before role folders do not hide them, while 16,384 prefixed entries still cap scanning', async t => {
  const { root } = await tempFixture(t);
  const now = RETENTION * 3;
  const [roleA, roleB] = await Promise.all([createRoleArtifacts(root), createRoleArtifacts(root)]);
  for (const role of [roleA, roleB]) await stampRoleArtifacts(role, 'ended', now - RETENTION);
  const noise = path.join(root, 'unrelated.tmp');
  await fs.writeFile(noise, 'keep', { mode: 0o600 });

  const realOpendir = fs.opendir, realLstat = fs.lstat, realRealpath = fs.realpath;
  const foreignInspected = [];
  const lstatMock = t.mock.method(fs, 'lstat', function (target, ...rest) {
    if (path.basename(String(target)).startsWith('foreign-')) foreignInspected.push(String(target));
    return realLstat.call(this, target, ...rest);
  });
  const realpathMock = t.mock.method(fs, 'realpath', function (target, ...rest) {
    if (path.basename(String(target)).startsWith('foreign-')) foreignInspected.push(String(target));
    return realRealpath.call(this, target, ...rest);
  });
  const opendirMock = t.mock.method(fs, 'opendir', async function (target, ...rest) {
    const dir = await realOpendir.call(this, target, ...rest);
    if (path.resolve(String(target)) !== root) return dir;
    return {
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 20_000; i++) yield { name: `foreign-${i}`, isDirectory: () => i % 2 === 0 };
        for await (const entry of dir) yield entry;
      },
    };
  });

  await sweepRoleArtifacts(root, { now });
  opendirMock.mock.restore();
  lstatMock.mock.restore();
  realpathMock.mock.restore();

  assert.deepEqual(foreignInspected, [], 'foreign entries are never lstat/realpath inspected');
  assert.deepEqual(await fs.readdir(root), ['unrelated.tmp'], 'role folders after 20,000 foreign entries are swept');

  // Names carrying the role prefix still count toward the 16,384 scan cap.
  const roleC = await createRoleArtifacts(root);
  await stampRoleArtifacts(roleC, 'ended', now - RETENTION);
  const prefixCapMock = t.mock.method(fs, 'opendir', async function (target, ...rest) {
    const dir = await realOpendir.call(this, target, ...rest);
    if (path.resolve(String(target)) !== root) return dir;
    return {
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 16_384; i++) yield { name: `agentrix-role-worktree-${i}`, isDirectory: () => true };
        for await (const entry of dir) yield entry;
      },
    };
  });
  await sweepRoleArtifacts(root, { now });
  prefixCapMock.mock.restore();
  assert.ok(await fs.lstat(roleC.folder).then(() => true, () => false), 'role folder past 16,384 prefixed entries is skipped');
});

test('SSH tool server keeps startup and 1-minute sweep throttling with no daily stamp or lock files', async t => {
  const { dir, root, env } = await tempFixture(t);
  let current = RETENTION * 3;
  const walks = countOpendirs(t, root);
  const first = await createRoleArtifacts(root);
  await stampRoleArtifacts(first, 'ended', current - RETENTION);

  const realRm = fs.rm;
  let waitRemoved = Promise.withResolvers(), watchFolder = first.folder;
  t.mock.method(fs, 'rm', async function (target, ...rest) {
    const res = await realRm.call(this, target, ...rest);
    if (path.resolve(String(target)) === watchFolder) waitRemoved.resolve();
    return res;
  });

  const { tools } = createRoleTools({ env, cwd: dir, tempRoot: root, cleanup: true, ssh: true, now: () => current, engine: makeFakeEngine() });
  await waitRemoved.promise;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(walks(), 1, 'SSH server sweeps at startup');
  assert.deepEqual(await fs.readdir(root), [], 'no daily stamp or lock file created on SSH host');

  const second = await createRoleArtifacts(root);
  await stampRoleArtifacts(second, 'ended', current - RETENTION);
  current += 59_999;
  const { id: id1 } = await tools.start_role({ seat: 'developer', title: 'First', brief: 'Check', readOnly: true });
  await tools.role_result({ id: id1 });
  assert.equal(walks(), 1, 'SSH server does not sweep again within 1 minute');
  assert.ok(await fs.lstat(second.folder).then(() => true, () => false));

  current += 1;
  waitRemoved = Promise.withResolvers();
  watchFolder = second.folder;
  const { id: id2 } = await tools.start_role({ seat: 'developer', title: 'Second', brief: 'Check', readOnly: true });
  await tools.role_result({ id: id2 });
  await waitRemoved.promise;
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(walks(), 2, 'SSH server sweeps again after 1 minute on role end');
  assert.equal(await fs.lstat(second.folder).then(() => true, () => false), false);
  assert.equal((await fs.readdir(root)).some(name => name.startsWith('.agentrix-role-sweep')), false);
});

test('sessionsIdle, AGENTRIX_DATA_DIR gating, and will-quit disposal behave cleanly', async () => {
  assert.equal(sessionsIdle(null), true);
  assert.equal(sessionsIdle(new Map()), true);
  assert.equal(sessionsIdle(new Map([['a', { codexActivity: 'complete' }]])), true);
  assert.equal(sessionsIdle(new Map([['a', { codexActivity: 'working' }]])), false);
  assert.equal(sessionsIdle(new Map([['a', { nativeState: 'running' }]])), false);
  assert.equal(sessionsIdle(new Map([['a', { completionWork: { reading: true } }]])), false);
  assert.equal(sessionsIdle(new Map([['a', { calls: { openDispatch: () => ({ count: 1 }) } }]])), false);

  const clock = makeClock(1000);
  let sweeps = 0;
  const isolated = createRoleSweep({
    sweep: async () => { sweeps++; }, env: { AGENTRIX_DATA_DIR: '/tmp/isolated' },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
  });
  isolated.start();
  assert.equal(clock.pending().length, 0);
  await isolated.runNow();
  assert.equal(sweeps, 0);

  let quitHandler = null;
  const app = { once(event, fn) { if (event === 'will-quit') quitHandler = fn; } };
  const gate = Promise.withResolvers();
  const controller = startRoleSweep({
    app, env: {}, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    sweep: async () => { sweeps++; await gate.promise; },
  });
  assert.equal(clock.pending().length, 1);
  const inFlight = controller.runNow();
  assert.equal(sweeps, 1);
  quitHandler();
  gate.resolve();
  await inFlight;
  assert.equal(clock.pending().length, 0, 'dispose during in-flight sweep schedules no further timers');
});
