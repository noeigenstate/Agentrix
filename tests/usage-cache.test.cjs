require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rateLimits } = require('../electron/features/claude-sdk/limits.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createUsageCache } = require('../electron/features/native-session/usage-cache.cjs');
const { fillUnmeasuredWindows, subscriptionLimits, unavailableLimits } = require('../electron/features/native-session/usage.cjs');
const { recoveryWarnings } = require('../electron/features/native-session/storage.cjs');
const { agyAccountLimits } = require('../electron/features/agy-acp/usage.cjs');

const HOUR = 3600000;
const BASE = Date.UTC(2026, 11, 20, 18, 0, 0);
const RESET_5H = BASE + 5 * HOUR;
const RESET_7D = BASE + 4 * 24 * HOUR;
const cli = { claude: { status: 'ok' }, codex: { status: 'ok' } };
const connection = (at = BASE, scopeId = 'account-a', kind = 'subscription') => ({ kind, observedAt: at, scopeId, source: 'offline', active: false });
const account = (at = BASE, percent = 35, scopeId = 'account-a', resetsAt = RESET_5H, weekly = null) => ({
  at, source: 'Claude', connection: connection(at, scopeId),
  limits: [
    { minutes: 300, percent, resetsAt },
    ...(weekly == null ? [] : [{ minutes: 10080, percent: weekly, resetsAt: RESET_7D }]),
  ],
});
const agyReading = (at = BASE, gemini = 25, thirdParty = 60) => agyAccountLimits({
  at, source: 'Antigravity', connection: { kind: 'subscription', source: 'Antigravity', observedAt: at },
  limits: [{ id: 'gemini', minutes: 300, percent: gemini, resetsAt: RESET_5H }, { id: '3p', minutes: 300, percent: thirdParty, resetsAt: RESET_5H }],
});

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-usage-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeClaudeStub(billing = 'subscription', onCreate = null) {
  let mode = billing;
  return {
    facts: () => [],
    route: () => ({ billing: mode, refusal: null, choice: mode }),
    setBilling(next) { if (next) mode = next; },
    credentials: { save() { mode = 'api'; return { saved: true }; }, clear() { mode = 'subscription'; return { saved: false }; } },
    usage: { summary: () => ({}) },
    ...(onCreate ? { create: onCreate } : {}),
  };
}

test('Claude rate_limit_event without utilization preserves known percent and observation time for same window and reset time, but drops on reset change or expiry', () => {
  const resetSec = Math.floor(RESET_5H / 1000);
  const first = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.42, resetsAt: resetSec } },
    null, 'sess-1', BASE, 'subscription',
  );
  assert.equal(first.limitsById.five_hour.primary.usedPercent, 42);
  assert.equal(first.observedAtMs, BASE);

  const withoutPercent = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec } },
    first, 'sess-1', BASE + 60000, 'subscription',
  );
  assert.equal(withoutPercent.limitsById.five_hour.primary.usedPercent, 42);
  assert.equal(withoutPercent.limitsById.five_hour.primary.resetsAtMs, resetSec * 1000);
  assert.equal(withoutPercent.observedAtMs, BASE, 'keeps original reading time when no fresh percentage arrived');

  const changedReset = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec + 18000 } },
    withoutPercent, 'sess-1', BASE + 120000, 'subscription',
  );
  assert.equal(changedReset.limitsById.five_hour.primary.usedPercent, null, 'a new reset window cannot inherit the previous percentage');
  assert.equal(changedReset.limitsById.five_hour.primary.resetsAtMs, (resetSec + 18000) * 1000);
  assert.equal(changedReset.observedAtMs, BASE + 120000);

  const expired = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec } },
    first, 'sess-1', resetSec * 1000, 'subscription',
  );
  assert.equal(expired.limitsById.five_hour.primary.usedPercent, null, 'a window at or past its reset time cannot reuse the old percentage');
});

test('newer Claude session rate_limit_event with usedPercent null keeps account percentage and reading time for same account and reset, drops on reset change or account switch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const directory = makeDir(t);
  let publish, currentConnection = connection(BASE, 'account-a');
  let currentLimits = { claude: subscriptionLimits(account(BASE, 35, 'account-a', RESET_5H, 12), 'claude-account', 120000, BASE) };
  const claude = makeClaudeStub('subscription', (spec, emit) => {
    const stream = createEventStream(spec, emit);
    publish = payload => stream.publish('limits.updated', payload);
    return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
  });
  const native = createNativeSessions({
    directory, claude, codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    connections: async () => ({ claude: currentConnection }),
    usageInputs: async () => ({ cli, limits: currentLimits }),
  });
  t.after(() => native.close());
  await native.start('t', { agent: 'claude' });

  const initial = (await native.usage('p')).agents.claude.limits;
  assert.equal(initial.limitsById.subscription.primary.usedPercent, 35);
  assert.equal(initial.observedAtMs, BASE);

  t.mock.timers.tick(60000);
  const resetSec = Math.floor(RESET_5H / 1000);
  const sameReset = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec } },
    null, 'sess-1', Date.now(), 'subscription',
  );
  publish(sameReset);
  const kept = (await native.usage('p')).agents.claude.limits;
  assert.equal(kept.limitsById.five_hour.primary.usedPercent, 35, 'same account, window and reset time preserves last known percent');
  assert.equal(kept.observedAtMs, BASE, 'preserves original reading time of the known percent');
  assert.equal(kept.limitsById.seven_day.primary.usedPercent, 12, 'keeps other unexpired window from the same account');

  t.mock.timers.tick(60000);
  const nextReset = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec + 18000 } },
    sameReset, 'sess-1', Date.now(), 'subscription',
  );
  publish(nextReset);
  const changed = (await native.usage('p')).agents.claude.limits;
  assert.equal(changed.limitsById.five_hour.primary.usedPercent, null, 'changed reset time drops the old percent');
  assert.equal(changed.limitsById.five_hour.primary.resetsAtMs, (resetSec + 18000) * 1000);

  t.mock.timers.tick(60000);
  currentConnection = connection(Date.now(), 'account-b');
  currentLimits = {};
  const otherAccount = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: resetSec } },
    null, 'sess-2', Date.now() + 1, 'subscription',
  );
  publish(otherAccount);
  const afterSwitch = (await native.usage('p')).agents.claude.limits;
  assert.equal(afterSwitch.limitsById.five_hour.primary.usedPercent, null, 'different account cannot reuse old account percentage');
});

test('startup usage cache returns immediately without waiting for CLI checks or network, refreshes in background, notifies and skips unchanged writes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const directory = makeDir(t), cacheFile = path.join(directory, 'usage-cache.json');

  // Verify createUsageCache skips disk writes when content is unchanged.
  let writes = 0;
  const direct = createUsageCache(cacheFile, { write: (file, value) => { writes++; fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); } });
  const sample = { connection: connection(BASE, 'account-a'), limits: subscriptionLimits(account(BASE, 35, 'account-a', RESET_5H, 12), 'claude-account', 120000, BASE) };
  assert.equal(direct.update('local:p', { claude: sample }), true);
  assert.equal(writes, 1);
  assert.equal(direct.update('local:p', { claude: sample }), false, 'unchanged content does not rewrite disk');
  assert.equal(writes, 1);
  fs.rmSync(cacheFile, { force: true });

  // Run 1: populate cache for claude, codex and agy.
  const firstRun = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ claude: connection(BASE, 'account-a'), codex: connection(BASE, 'codex-a') }),
    usageInputs: async () => ({
      cli,
      limits: {
        claude: subscriptionLimits(account(BASE, 35, 'account-a', RESET_5H, 12), 'claude-account', 120000, BASE),
        codex: subscriptionLimits(account(BASE, 48, 'codex-a', RESET_5H), 'codex-account', 60000, BASE),
        agy: agyReading(BASE, 25, 60),
      },
    }),
  });
  await firstRun.usage('p');
  await firstRun.close();
  assert.ok(fs.existsSync(cacheFile), 'usage-cache.json written on first numeric reading');

  // Run 2: restart 5 minutes later (stale). Wire through real createHostInputs with gated CLI checks & refresh.
  t.mock.timers.tick(5 * 60000);
  const now = Date.now();
  const checkStarted = Promise.withResolvers(), checkGate = Promise.withResolvers(), readGate = Promise.withResolvers();
  const notified = Promise.withResolvers(), secondNotify = Promise.withResolvers();
  let checkCalls = 0, codexCheckCalls = 0, notifyCount = 0;
  const project = { id: 'p', kind: 'local', path: directory };
  const freshLimits = {
    claude: subscriptionLimits(account(now, 52, 'account-a', RESET_5H, 15), 'claude-account', 120000, now),
    codex: subscriptionLimits(account(now, 61, 'codex-a', RESET_5H), 'codex-account', 60000, now),
    agy: agyReading(now, 30, 65),
  };
  let returnedLimits = {};
  const deps = {
    shellPathReady: Promise.resolve(),
    store: { projects: [project] },
    checkClaude: () => { checkCalls++; checkStarted.resolve(); return checkGate.promise; },
    codexExecutable: async () => { codexCheckCalls++; return 'fake-codex'; },
    nativeEnvironment: () => ({}),
    readNativeSubscriptionLimits: () => returnedLimits,
    projectAccounts: {
      snapshot: () => ({ claude: { connection: connection(now, 'account-a') }, codex: { connection: connection(now, 'codex-a') } }),
      read: async (_entry, { onCached }) => {
        returnedLimits = { claude: freshLimits.claude };
        onCached();
        await readGate.promise;
        returnedLimits = freshLimits;
        onCached();
        return {};
      },
    },
    send: (channel, payload) => {
      if (channel !== 'agents:usage-changed') return;
      if (++notifyCount === 1) notified.resolve(payload);
      else secondNotify.resolve(payload);
    },
  };
  const hostInputs = createHostInputs(deps);
  const secondRun = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    validateProject: () => project,
    connections: async () => ({ claude: connection(now, 'account-a'), codex: connection(now, 'codex-a') }),
    usageInputs: hostInputs.readNativeUsageInputs,
  });
  t.after(() => secondRun.close());

  // First usage() returns cached numbers immediately while checkClaude is still pending.
  const immediate = await secondRun.usage('p');
  assert.equal(immediate.agents.claude.limits.limitsById.subscription.primary.usedPercent, 35);
  assert.equal(immediate.agents.claude.limits.limitsById.subscription.secondary.usedPercent, 12);
  assert.equal(immediate.agents.claude.limits.state, 'stale', 'old cached data keeps existing stale state');
  assert.equal(immediate.agents.codex.limits.limitsById.subscription.primary.usedPercent, 48);
  assert.equal(immediate.agents.agy.limits.limitsById.gemini.primary.usedPercent, 25);
  await checkStarted.promise;
  assert.equal(checkCalls, 1, 'background refresh started without blocking first usage()');

  // Release CLI check: first provider publishes fresh claude -> notifies agents:usage-changed.
  checkGate.resolve({ status: 'ok' });
  assert.deepEqual(await notified.promise, { projectId: 'p' });

  // Coalesced re-read while readGate is still pending must not re-run checkClaude or codexExecutable.
  const mid = await secondRun.usage('p');
  assert.equal(mid.agents.claude.limits.limitsById.subscription.primary.usedPercent, 52);
  assert.equal(mid.agents.claude.limits.state, 'ready');
  assert.equal(checkCalls, 1, 'coalesced read skips redundant checkClaude');
  assert.equal(codexCheckCalls, 1, 'coalesced read skips redundant codexExecutable');

  readGate.resolve();
  assert.deepEqual(await secondNotify.promise, { projectId: 'p' });
  const after = await secondRun.usage('p');
  assert.equal(after.agents.codex.limits.limitsById.subscription.primary.usedPercent, 61);
  assert.equal(after.agents.agy.limits.limitsById.gemini.primary.usedPercent, 30);
});

test('corrupt cache file or unrecognized version is treated as absent without warnings, and startup cache preserves rate_limit_event percent', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  for (const content of ['{broken', '', '[]', 'null', JSON.stringify({ version: 2, projects: { 'local:p': {} } }), JSON.stringify({ version: 0, projects: {} })]) {
    const directory = makeDir(t);
    fs.writeFileSync(path.join(directory, 'usage-cache.json'), content, { mode: 0o600 });
    let calls = 0;
    const native = createNativeSessions({
      directory, claude: makeClaudeStub(), codex: {}, emit() {},
      connections: async () => ({ claude: connection(BASE, 'account-a') }),
      usageInputs: async () => { calls++; return { cli, limits: { claude: subscriptionLimits(account(BASE, 19, 'account-a'), 'claude-account', 120000, BASE) } }; },
    });
    const usage = await native.usage('p');
    assert.equal(calls, 1, `bad cache ${content.slice(0, 12)} falls through to normal full read`);
    assert.equal(usage.agents.claude.limits.limitsById.subscription.primary.usedPercent, 19);
    assert.deepEqual(recoveryWarnings(directory), [], 'corrupt cache does not emit storage recovery warnings');
    await native.close();
  }

  // Startup cache + rate_limit_event without utilization waits for same-account confirmation before filling cached percent.
  const directory = makeDir(t);
  const seed = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ claude: connection(BASE, 'account-a') }),
    usageInputs: async () => ({ cli, limits: { claude: subscriptionLimits(account(BASE, 35, 'account-a', RESET_5H), 'claude-account', 120000, BASE) } }),
  });
  await seed.usage('p');
  await seed.close();

  t.mock.timers.tick(60000);
  let publish;
  const connGate = Promise.withResolvers(), inputGate = Promise.withResolvers(), confirmedNotify = Promise.withResolvers();
  const restarted = createNativeSessions({
    directory,
    claude: makeClaudeStub('subscription', (spec, emit) => {
      const stream = createEventStream(spec, emit);
      publish = payload => stream.publish('limits.updated', payload);
      return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
    }),
    codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    notifyUsageChanged: id => confirmedNotify.resolve(id),
    connections: () => connGate.promise,
    usageInputs: () => inputGate.promise,
  });
  t.after(() => restarted.close());
  await restarted.start('t', { agent: 'claude' });
  publish(rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: Math.floor(RESET_5H / 1000) } },
    null, 'sess-boot', Date.now(), 'subscription',
  ));
  const booted = (await restarted.usage('p')).agents.claude.limits;
  assert.equal(booted.limitsById.five_hour.primary.usedPercent, null, 'unconfirmed cache must not merge before same account is confirmed');
  assert.equal(booted.accountScopeId, undefined);
  connGate.resolve({ claude: connection(Date.now(), 'account-a') });
  inputGate.resolve({ cli, limits: {} });
  assert.equal(await confirmedNotify.promise, 'p');
  const confirmed = (await restarted.usage('p')).agents.claude.limits;
  assert.equal(confirmed.limitsById.five_hour.primary.usedPercent, 35);
  assert.equal(confirmed.observedAtMs, BASE);
});

test('account switch, logout and switching to API billing stop showing old account cached numbers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  async function seedDir() {
    const dir = makeDir(t);
    const run = createNativeSessions({
      directory: dir, claude: makeClaudeStub(), codex: {}, emit() {},
      connections: async () => ({ claude: connection(BASE, 'account-a'), codex: connection(BASE, 'codex-a') }),
      usageInputs: async () => ({
        cli,
        limits: {
          claude: subscriptionLimits(account(BASE, 35, 'account-a'), 'claude-account', 120000, BASE),
          codex: subscriptionLimits(account(BASE, 44, 'codex-a'), 'codex-account', 60000, BASE),
        },
      }),
    });
    await run.usage('p');
    await run.close();
    return dir;
  }

  // 1. Account switch (account-a -> account-b without limits yet) clears old numbers and disk cache.
  const dirSwitch = await seedDir();
  t.mock.timers.tick(1000);
  const switchedNotify = Promise.withResolvers();
  const runSwitch = createNativeSessions({
    directory: dirSwitch, claude: makeClaudeStub(), codex: {}, emit() {},
    notifyUsageChanged: id => switchedNotify.resolve(id),
    connections: async () => ({ claude: connection(Date.now(), 'account-b'), codex: connection(Date.now(), 'codex-b') }),
    usageInputs: async () => ({ cli, limits: {} }),
  });
  assert.equal((await runSwitch.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 35);
  assert.equal(await switchedNotify.promise, 'p');
  const afterSwitch = await runSwitch.usage('p');
  assert.equal(afterSwitch.agents.claude.limits, null);
  assert.equal(afterSwitch.agents.codex.limits, null);
  await runSwitch.close();
  assert.equal(createUsageCache(path.join(dirSwitch, 'usage-cache.json')).get('local:p'), null);

  // 2. Logout clears old numbers and disk cache.
  const dirLogout = await seedDir();
  t.mock.timers.tick(1000);
  const logoutNotify = Promise.withResolvers();
  const runLogout = createNativeSessions({
    directory: dirLogout, claude: makeClaudeStub(), codex: {}, emit() {},
    notifyUsageChanged: id => logoutNotify.resolve(id),
    connections: async () => ({ claude: connection(Date.now(), 'account-a', 'none'), codex: connection(Date.now(), 'codex-a', 'none') }),
    usageInputs: async () => ({ cli, limits: {} }),
  });
  await runLogout.usage('p');
  assert.equal(await logoutNotify.promise, 'p');
  const afterLogout = await runLogout.usage('p');
  assert.equal(afterLogout.agents.claude.limits, null);
  assert.equal(afterLogout.agents.codex.limits, null);
  await runLogout.close();
  assert.equal(createUsageCache(path.join(dirLogout, 'usage-cache.json')).get('local:p'), null);

  // 3. Switching to API billing (Claude keySave / route='api' and Codex connection kind='api') drops old subscription numbers.
  const dirKeySave = await seedDir();
  const runKey = createNativeSessions({
    directory: dirKeySave, claude: makeClaudeStub('subscription'), codex: {}, emit() {},
    connections: async () => ({ claude: connection(BASE, 'account-a') }),
    usageInputs: async () => ({ cli, limits: {} }),
  });
  runKey.keySave(['sk', 'ant', 'api03', 'billing-switch-fixture'].join('-'));
  assert.equal(createUsageCache(path.join(dirKeySave, 'usage-cache.json')).get('local:p')?.claude, undefined, 'keySave clears cached Claude subscription');
  await runKey.close();

  const dirApi = await seedDir();
  t.mock.timers.tick(1000);
  const apiNotify = Promise.withResolvers();
  const runApi = createNativeSessions({
    directory: dirApi, claude: makeClaudeStub('api'), codex: {}, emit() {},
    notifyUsageChanged: id => apiNotify.resolve(id),
    connections: async () => ({ claude: { kind: 'api', active: false, source: null, observedAt: Date.now() }, codex: connection(Date.now(), 'codex-key', 'api') }),
    usageInputs: async () => ({ cli, limits: { claude: subscriptionLimits(account(Date.now(), 35, 'account-a'), 'claude-account', 120000, Date.now()) } }),
  });
  const firstApi = await runApi.usage('p');
  assert.equal(firstApi.agents.claude.limits, null, 'Claude API billing never hydrates old subscription cache');
  assert.equal(firstApi.agents.claude.connection.kind, 'api');
  assert.equal(await apiNotify.promise, 'p');
  const afterApi = await runApi.usage('p');
  assert.equal(afterApi.agents.claude.limits, null);
  assert.equal(afterApi.agents.codex.limits, null);
  await runApi.close();
  assert.equal(createUsageCache(path.join(dirApi, 'usage-cache.json')).get('local:p'), null);
});

test('expired cached windows never report stale percentages as current and isolated directories keep separate caches', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const dirA = makeDir(t), dirB = makeDir(t);
  const seed = createNativeSessions({
    directory: dirA, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ claude: connection(BASE, 'account-a') }),
    usageInputs: async () => ({ cli, limits: { claude: subscriptionLimits(account(BASE, 35, 'account-a', RESET_5H), 'claude-account', 120000, BASE) } }),
  });
  await seed.usage('p');
  await seed.close();

  // Isolated directory B has no cache from A.
  let bCalls = 0;
  const runB = createNativeSessions({
    directory: dirB, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({}),
    usageInputs: async () => { bCalls++; return { cli, limits: {} }; },
  });
  const fromB = await runB.usage('p');
  assert.equal(bCalls, 1);
  assert.equal(fromB.agents.claude.limits, null);
  await runB.close();

  // After RESET_5H, dirA hydrates the window with usedPercent: null and preserves resetsAtMs.
  t.mock.timers.tick(5 * HOUR);
  const gate = Promise.withResolvers();
  const runA = createNativeSessions({
    directory: dirA, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: () => gate.promise,
    usageInputs: () => gate.promise,
  });
  t.after(() => runA.close());
  const expired = (await runA.usage('p')).agents.claude.limits.limitsById.subscription.primary;
  assert.deepEqual(expired, { usedPercent: null, windowDurationMins: 300, resetsAtMs: RESET_5H });
});

test('SSH projects use startup cache, read remoteLimits in parallel, and never let cache hide unreadable or server reasons', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const directory = makeDir(t);
  const forbidden = () => assert.fail('SSH must not read local usageInputs');

  // Run 1: prove remoteLimits runs in parallel across claude, codex and agy.
  const gates = { claude: Promise.withResolvers(), codex: Promise.withResolvers(), agy: Promise.withResolvers() };
  const allStarted = Promise.withResolvers(), started = [];
  const run1 = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    validateProject: () => ({ kind: 'ssh' }),
    connections: async () => ({}),
    usageInputs: forbidden,
    remoteLimits: (_projectId, agent) => {
      started.push(agent);
      if (started.length === 3) allStarted.resolve();
      return gates[agent].promise;
    },
  });
  const reading = run1.usage('remote');
  await allStarted.promise;
  assert.deepEqual([...started].sort(), ['agy', 'claude', 'codex'], 'SSH remoteLimits runs in parallel across CLIs');
  gates.claude.resolve(subscriptionLimits(account(BASE, 37, null, RESET_5H), 'claude-ssh-account', 120000, BASE));
  gates.codex.resolve(subscriptionLimits(account(BASE, 25, null, RESET_5H), 'codex-ssh-account', 60000, BASE));
  gates.agy.resolve({ ...agyReading(BASE, 40, 50), scopeId: 'agy-ssh-account' });
  const initial = await reading;
  assert.equal(initial.agents.claude.limits.limitsById.subscription.primary.usedPercent, 37);
  await run1.close();

  // Run 2: restart returns cached SSH usage immediately, then refreshes in background and notifies.
  t.mock.timers.tick(5 * 60000);
  const gate2 = Promise.withResolvers(), notify2 = Promise.withResolvers();
  const run2 = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    validateProject: () => ({ kind: 'ssh' }),
    notifyUsageChanged: id => notify2.resolve(id),
    connections: async () => ({}),
    usageInputs: forbidden,
    remoteLimits: async (_projectId, agent) => {
      await gate2.promise;
      return agent === 'claude' ? subscriptionLimits(account(Date.now(), 51, null, RESET_5H), 'claude-ssh-account', 120000, Date.now()) : null;
    },
  });
  const cachedSsh = await run2.usage('remote');
  assert.equal(cachedSsh.agents.claude.limits.limitsById.subscription.primary.usedPercent, 37);
  assert.equal(cachedSsh.agents.claude.limits.state, 'stale');
  gate2.resolve();
  assert.equal(await notify2.promise, 'remote');
  const freshSsh = await run2.usage('remote');
  assert.equal(freshSsh.agents.claude.limits.limitsById.subscription.primary.usedPercent, 51);
  // Codex returned null while only disk-cached: unreadable reason must NOT be hidden by disk cache.
  assert.deepEqual([freshSsh.agents.codex.limits.state, freshSsh.agents.codex.limits.reason], ['unavailable', '暂时无法读取远端 Codex 的额度。']);
  await run2.close();

  // Run 3: server reports explicit reason (signed out) -> replaces cached Claude numbers and clears disk cache.
  const notify3 = Promise.withResolvers();
  const signedOut = '服务器上的 Claude Code 没有登录，登录后才能看到额度。';
  const run3 = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    validateProject: () => ({ kind: 'ssh' }),
    notifyUsageChanged: id => notify3.resolve(id),
    connections: async () => ({}),
    usageInputs: forbidden,
    remoteLimits: async (_projectId, agent) => agent === 'claude' ? unavailableLimits('claude-ssh-account', signedOut) : null,
  });
  assert.equal((await run3.usage('remote')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 51);
  assert.equal(await notify3.promise, 'remote');
  const afterReason = (await run3.usage('remote')).agents.claude.limits;
  assert.deepEqual([afterReason.state, afterReason.reason], ['unavailable', signedOut]);
  await run3.close();
  assert.equal(createUsageCache(path.join(directory, 'usage-cache.json')).get('ssh:remote')?.claude, undefined);
});

test('forgetProject deletes cached usage even while background refresh is pending, and cache never writes secrets or emails', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const directory = makeDir(t), cacheFile = path.join(directory, 'usage-cache.json');
  const fakeKey = ['sk', 'ant', 'api03', 'never-persist-secret'].join('-');
  const fakeEmail = 'owner@example.invalid';
  const fakeToken = 'Bearer fake-oauth-token-12345';

  const run1 = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({
      claude: { kind: 'subscription', observedAt: BASE, scopeId: fakeEmail, source: fakeToken, active: false, email: fakeEmail, accessToken: fakeKey },
    }),
    usageInputs: async () => ({
      cli,
      limits: {
        claude: {
          ...subscriptionLimits(account(BASE, 35, fakeEmail, RESET_5H), 'claude-account', 120000, BASE),
          source: fakeKey,
          credentials: { apiKey: fakeKey, email: fakeEmail, token: fakeToken },
        },
      },
    }),
  });
  await run1.usage('p');
  await run1.usage('q');
  await run1.close();

  const raw = fs.readFileSync(cacheFile, 'utf8');
  assert.doesNotMatch(raw, new RegExp(`${fakeKey}|${fakeEmail}|fake-oauth-token|accessToken|credentials`));
  const parsed = JSON.parse(raw);
  assert.ok(parsed.projects['local:p'] && parsed.projects['local:q']);

  // Restart, trigger background refresh for 'p', forget 'p' before refresh resolves.
  const gate = Promise.withResolvers(), doneConnections = Promise.withResolvers(), notifications = [];
  const run2 = createNativeSessions({
    directory, claude: makeClaudeStub(), codex: {}, emit() {},
    notifyUsageChanged: id => notifications.push(id),
    connections: async () => {
      await gate.promise;
      queueMicrotask(() => doneConnections.resolve());
      return { claude: connection(BASE + 1000, 'account-a') };
    },
    usageInputs: async () => {
      await gate.promise;
      return { cli, limits: { claude: subscriptionLimits(account(BASE + 1000, 60, 'account-a'), 'claude-account', 120000, BASE + 1000) } };
    },
  });
  assert.equal((await run2.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 35);
  run2.forgetProject('p');
  gate.resolve();
  await doneConnections.promise;
  assert.deepEqual(notifications, []);
  await run2.close();

  const remaining = createUsageCache(cacheFile);
  assert.equal(remaining.get('local:p'), null, 'deleted project cache stays removed');
  assert.ok(remaining.get('local:q')?.claude, 'other project cache stays intact');
});

test('unconfirmed startup cache never fills an unnamed live session reading or writes back, and clears once another account is confirmed', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const donorA = subscriptionLimits(account(BASE, 88, 'account-a', RESET_5H, 77), 'claude-account', 120000, BASE);
  const unnamedB = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: Math.floor((RESET_5H + 60000) / 1000) } },
    null, 'sess-b', BASE + 4000, 'subscription',
  );
  const untouched = fillUnmeasuredWindows(unnamedB, [donorA], { now: BASE + 5000, grouped: false });
  assert.equal(untouched.limitsById.seven_day, undefined, 'account-scoped donor cannot fill unnamed reading without confirmation');
  assert.equal(untouched.accountScopeId, undefined);
  assert.equal(fillUnmeasuredWindows(unnamedB, [donorA], { now: BASE + 5000, grouped: false, accountScopeId: 'account-b' }).limitsById.seven_day, undefined);
  assert.equal(fillUnmeasuredWindows(unnamedB, [donorA], { now: BASE + 5000, grouped: false, accountScopeId: 'account-a' }).limitsById.seven_day.primary.usedPercent, 77);

  // End-to-end: Account A cached -> restart -> Account B unnamed live event before first usage() with unreadable account cache.
  const dirA = makeDir(t), cacheFileA = path.join(dirA, 'usage-cache.json');
  const seedA = createNativeSessions({
    directory: dirA, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ claude: connection(BASE, 'account-a') }),
    usageInputs: async () => ({ cli, limits: { claude: donorA } }),
  });
  await seedA.usage('p');
  await seedA.close();
  const rawBeforeA = fs.readFileSync(cacheFileA, 'utf8');

  t.mock.timers.tick(5000);
  let publishA, currentConnA = { kind: 'subscription', active: true, source: 'claude-sdk', observedAt: Date.now() }, bgRunsA = 0;
  const bgDoneA = Promise.withResolvers();
  const runA = createNativeSessions({
    directory: dirA,
    claude: makeClaudeStub('subscription', (spec, emit) => {
      const stream = createEventStream(spec, emit);
      publishA = payload => stream.publish('limits.updated', payload);
      return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
    }),
    codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    connections: async () => ({ claude: currentConnA }),
    usageInputs: async () => { if (++bgRunsA === 1) queueMicrotask(() => bgDoneA.resolve()); return { cli, limits: {} }; },
  });
  t.after(() => runA.close());
  await runA.start('t', { agent: 'claude' });
  publishA(rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: Math.floor((RESET_5H + 60000) / 1000) } },
    null, 'sess-b', Date.now(), 'subscription',
  ));
  const firstA = (await runA.usage('p')).agents.claude.limits;
  assert.equal(firstA.limitsById.five_hour.primary.usedPercent, null);
  assert.equal(firstA.limitsById.seven_day, undefined);
  assert.equal(firstA.accountScopeId, undefined);
  await bgDoneA.promise;
  const secondA = (await runA.usage('p')).agents.claude.limits;
  assert.equal(secondA.limitsById.five_hour.primary.usedPercent, null);
  assert.equal(secondA.limitsById.seven_day, undefined);
  assert.equal(secondA.accountScopeId, undefined);
  assert.equal(fs.readFileSync(cacheFileA, 'utf8'), rawBeforeA, 'unconfirmed cache is never merged or rewritten to disk');
  currentConnA = connection(Date.now() + 1000, 'account-b');
  assert.equal((await runA.usage('p')).agents.claude.limits, null);
  assert.equal(createUsageCache(cacheFileA).get('local:p'), null, 'confirmed other account clears old disk cache immediately');
});

test('normal restart still shows cached numbers immediately, blocks later unconfirmed session merge, and drops on account change', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const dir = makeDir(t), cacheFile = path.join(dir, 'usage-cache.json');
  const seed = createNativeSessions({
    directory: dir, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ claude: connection(BASE, 'account-a') }),
    usageInputs: async () => ({ cli, limits: { claude: subscriptionLimits(account(BASE, 88, 'account-a', RESET_5H, 77), 'claude-account', 120000, BASE) } }),
  });
  await seed.usage('p');
  await seed.close();
  const rawBefore = fs.readFileSync(cacheFile, 'utf8');

  t.mock.timers.tick(5000);
  let publish, currentConn = { kind: 'unknown', active: false, source: null, observedAt: null }, bgRuns = 0;
  const bgDone = Promise.withResolvers();
  const run = createNativeSessions({
    directory: dir,
    claude: makeClaudeStub('subscription', (spec, emit) => {
      const stream = createEventStream(spec, emit);
      publish = payload => stream.publish('limits.updated', payload);
      return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
    }),
    codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    connections: async () => ({ claude: currentConn }),
    usageInputs: async () => { if (++bgRuns === 1) queueMicrotask(() => bgDone.resolve()); return { cli, limits: {} }; },
  });
  t.after(() => run.close());

  const immediate = (await run.usage('p')).agents.claude.limits;
  assert.equal(immediate.limitsById.subscription.primary.usedPercent, 88, 'same-account startup still displays cached numbers immediately');
  assert.equal(immediate.limitsById.subscription.secondary.usedPercent, 77);
  await bgDone.promise;

  // Before account is confirmed, an unnamed live session event with matching reset time still cannot inherit Account A numbers.
  await run.start('t', { agent: 'claude' });
  currentConn = { kind: 'subscription', active: true, source: 'claude-sdk', observedAt: Date.now() };
  publish(rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: Math.floor(RESET_5H / 1000) } },
    null, 'sess-b', Date.now(), 'subscription',
  ));
  const live = (await run.usage('p')).agents.claude.limits;
  assert.equal(live.limitsById.five_hour.primary.usedPercent, null);
  assert.equal(live.limitsById.seven_day, undefined);
  assert.equal(fs.readFileSync(cacheFile, 'utf8'), rawBefore);

  currentConn = connection(Date.now() + 1000, 'account-b');
  assert.equal((await run.usage('p')).agents.claude.limits, null);
  assert.equal(createUsageCache(cacheFile).get('local:p'), null);
});

test('fillUnmeasuredWindows marks stale when inheriting an observedAtMs older than staleAfterMs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const now = BASE + 300000;
  const target = {
    scopeId: 'sess-1', billingRoute: 'subscription', observedAtMs: now, state: 'ready',
    limitsById: { five_hour: { primary: { usedPercent: null, windowDurationMins: 300, resetsAtMs: RESET_5H } } },
  };
  const oldDonor = {
    scopeId: 'claude-account:account-a', accountScopeId: 'account-a', billingRoute: 'subscription', observedAtMs: BASE, state: 'ready',
    limitsById: { five_hour: { primary: { usedPercent: 64, windowDurationMins: 300, resetsAtMs: RESET_5H } } },
  };
  const staleFilled = fillUnmeasuredWindows(target, [oldDonor], { now, grouped: false, accountScopeId: 'account-a' });
  assert.equal(staleFilled.limitsById.five_hour.primary.usedPercent, 64);
  assert.equal(staleFilled.observedAtMs, BASE);
  assert.equal(staleFilled.state, 'stale');

  const freshDonor = { ...oldDonor, observedAtMs: now - 60000 };
  assert.equal(fillUnmeasuredWindows(target, [freshDonor], { now, grouped: false, accountScopeId: 'account-a' }).state, 'ready');
  assert.equal(fillUnmeasuredWindows(target, [freshDonor], { now, grouped: false, accountScopeId: 'account-a', staleAfterMs: 30000 }).state, 'stale');

  // End-to-end through createNativeSessions when held ready reading ages past staleAfterMs before an unmeasured session event.
  const dir = makeDir(t);
  let publish, currentLimits = { claude: subscriptionLimits(account(BASE, 35, 'account-a', RESET_5H), 'claude-account', 120000, BASE) };
  const native = createNativeSessions({
    directory: dir,
    claude: makeClaudeStub('subscription', (spec, emit) => {
      const stream = createEventStream(spec, emit);
      publish = payload => stream.publish('limits.updated', payload);
      return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
    }),
    codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    connections: async () => ({ claude: connection(Date.now(), 'account-a') }),
    usageInputs: async () => ({ cli, limits: currentLimits }),
  });
  t.after(() => native.close());
  await native.start('t', { agent: 'claude' });
  assert.equal((await native.usage('p')).agents.claude.limits.state, 'ready');

  t.mock.timers.tick(300000);
  currentLimits = {};
  publish(rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: Math.floor(RESET_5H / 1000) } },
    null, 'sess-1', Date.now(), 'subscription',
  ));
  const aged = (await native.usage('p')).agents.claude.limits;
  assert.equal(aged.limitsById.five_hour.primary.usedPercent, 35);
  assert.equal(aged.observedAtMs, BASE);
  assert.equal(aged.state, 'stale');
});

test('unnamed readings never overwrite an account-scoped cache, while unnamed CLIs still update', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const directFile = path.join(makeDir(t), 'usage-cache.json');
  const cache = createUsageCache(directFile);
  const scopedA = { connection: connection(BASE, 'account-a'), limits: subscriptionLimits(account(BASE, 42, 'account-a', RESET_5H), 'claude-account', 120000, BASE) };
  const unnamedConn = { kind: 'subscription', source: 'offline', observedAt: BASE + 1000, active: false };
  const unnamed15 = { connection: unnamedConn, limits: subscriptionLimits({ at: BASE + 1000, source: 'Claude', connection: unnamedConn,
    limits: [{ minutes: 300, percent: 15, resetsAt: RESET_5H }] }, 'claude-account', 120000, BASE + 1000) };

  assert.equal(cache.update('local:p', { claude: scopedA, agy: { connection: { kind: 'subscription', source: 'Antigravity', observedAt: BASE }, limits: agyReading(BASE, 25, 60) } }), true);
  assert.equal(cache.update('local:p', { claude: unnamed15 }), false, 'unnamed reading must not overwrite account-scoped cache');
  assert.equal(cache.get('local:p').claude.connection.scopeId, 'account-a');
  assert.equal(cache.get('local:p').claude.limits.limitsById.subscription.primary.usedPercent, 42);
  assert.equal(cache.update('local:p', { agy: { connection: { kind: 'subscription', source: 'Antigravity', observedAt: BASE + 1000 }, limits: agyReading(BASE + 1000, 30, 65) } }), true);
  assert.equal(cache.get('local:p').agy.limits.limitsById.gemini.primary.usedPercent, 30);

  // End-to-end: Account A cached -> restart -> unnamed live reading arrives -> A stays on disk -> later Account B clears A.
  const dirA = makeDir(t), fileA = path.join(dirA, 'usage-cache.json');
  createUsageCache(fileA).update('local:p', { claude: scopedA });
  t.mock.timers.tick(5000);
  let connA = { kind: 'unknown', active: false, source: null, observedAt: null }, limitsA = { claude: unnamed15.limits };
  const bgA = Promise.withResolvers();
  const runA = createNativeSessions({
    directory: dirA, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ claude: connA }),
    usageInputs: async () => { queueMicrotask(() => bgA.resolve()); return { cli, limits: limitsA }; },
  });
  t.after(() => runA.close());
  assert.equal((await runA.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 42);
  await bgA.promise;
  await runA.usage('p');
  const kept = createUsageCache(fileA).get('local:p')?.claude;
  assert.equal(kept?.connection.scopeId, 'account-a', 'unnamed live reading must not erase Account A from disk cache');
  assert.equal(kept?.limits.limitsById.subscription.primary.usedPercent, 42);
  connA = connection(Date.now() + 1000, 'account-b');
  limitsA = {};
  assert.equal((await runA.usage('p')).agents.claude.limits, null);
  assert.equal(createUsageCache(fileA).get('local:p'), null);
});

test('unnamed disk cache never displays, merges or writes back once live connection names an account', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const unnamedConn = { kind: 'subscription', source: 'offline', observedAt: BASE, active: false };
  const unnamed42 = { connection: unnamedConn, limits: subscriptionLimits({ at: BASE, source: 'Claude', connection: unnamedConn,
    limits: [{ minutes: 300, percent: 42, resetsAt: RESET_5H }] }, 'claude-account', 120000, BASE) };
  const unmeasuredLive = rateLimits(
    { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: Math.floor(RESET_5H / 1000) } },
    null, 'sess-live', BASE + 5000, 'subscription',
  );
  assert.equal(fillUnmeasuredWindows(unmeasuredLive, [unnamed42.limits], { now: BASE + 5000, grouped: false, accountScopeId: 'account-a' }).limitsById.five_hour.primary.usedPercent, null);

  t.mock.timers.tick(5000);
  const dirNamed = makeDir(t), fileNamed = path.join(dirNamed, 'usage-cache.json');
  createUsageCache(fileNamed).update('local:p', { claude: unnamed42 });
  const bgNamed = Promise.withResolvers(), notifications = [];
  const unavailableA = subscriptionLimits({ resets: null, resetQuery: { state: 'unavailable' }, connection: connection(Date.now(), 'account-a') }, 'claude-account', 120000, Date.now());
  const runNamed = createNativeSessions({
    directory: dirNamed, claude: makeClaudeStub(), codex: {}, emit() {},
    notifyUsageChanged: id => notifications.push(id),
    connections: async () => { queueMicrotask(() => bgNamed.resolve()); return { claude: connection(Date.now(), 'account-a') }; },
    usageInputs: async () => ({ cli, limits: { claude: unavailableA } }),
  });
  t.after(() => runNamed.close());
  await runNamed.usage('p');
  await bgNamed.promise;
  const shown = (await runNamed.usage('p')).agents.claude;
  assert.equal(shown.connection.scopeId, 'account-a');
  assert.deepEqual(shown.limits?.limitsById ?? {}, {}, 'unnamed disk cache must not display under named live account');
  assert.equal(createUsageCache(fileNamed).get('local:p'), null, 'unnamed disk cache must not write back under named live account');
  assert.deepEqual(notifications, ['p']);

  // Unnamed disk cache + named live account + unmeasured live session event: must not merge or write back.
  const dirMerge = makeDir(t), fileMerge = path.join(dirMerge, 'usage-cache.json');
  createUsageCache(fileMerge).update('local:p', { claude: unnamed42 });
  let publish;
  const bgMerge = Promise.withResolvers();
  const runMerge = createNativeSessions({
    directory: dirMerge,
    claude: makeClaudeStub('subscription', (spec, emit) => {
      const stream = createEventStream(spec, emit);
      publish = payload => stream.publish('limits.updated', payload);
      return { start: async () => {}, close: async () => {}, snapshot: () => ({ state: 'idle' }) };
    }),
    codex: {}, resolveSpec: () => ({ projectId: 'p', terminalId: 't' }), emit() {},
    connections: async () => { queueMicrotask(() => bgMerge.resolve()); return { claude: connection(Date.now(), 'account-a') }; },
    usageInputs: async () => ({ cli, limits: {} }),
  });
  t.after(() => runMerge.close());
  await runMerge.start('t', { agent: 'claude' });
  publish(unmeasuredLive);
  assert.equal((await runMerge.usage('p')).agents.claude.limits.limitsById.five_hour.primary.usedPercent, null);
  await bgMerge.promise;
  assert.equal((await runMerge.usage('p')).agents.claude.limits.limitsById.five_hour.primary.usedPercent, null, 'unnamed disk cache must not merge into named live session');
  assert.equal(createUsageCache(fileMerge).get('local:p'), null);
});

test('live account outranks a future-dated disk cache after system clock rollback', async t => {
  const FUTURE = BASE + 60000;
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const futureA = { connection: connection(FUTURE, 'account-a'), limits: subscriptionLimits(account(FUTURE, 42, 'account-a', RESET_5H), 'claude-account', 120000, FUTURE) };
  const futureCodex = { connection: connection(FUTURE, 'codex-a'), limits: subscriptionLimits(account(FUTURE, 55, 'codex-a', RESET_5H), 'codex-account', 60000, FUTURE) };

  // 1. Account switch under clock rollback (cache at BASE+60000, live Account B at BASE with no numbers yet).
  const dirSwitch = makeDir(t), fileSwitch = path.join(dirSwitch, 'usage-cache.json');
  createUsageCache(fileSwitch).update('local:p', { claude: futureA });
  const bgSwitch = Promise.withResolvers(), switchNotes = [];
  let limitsSwitch = {};
  const runSwitch = createNativeSessions({
    directory: dirSwitch, claude: makeClaudeStub(), codex: {}, emit() {},
    notifyUsageChanged: id => switchNotes.push(id),
    connections: async () => { queueMicrotask(() => bgSwitch.resolve()); return { claude: connection(Date.now(), 'account-b') }; },
    usageInputs: async () => ({ cli, limits: limitsSwitch }),
  });
  t.after(() => runSwitch.close());
  assert.equal((await runSwitch.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 42);
  await bgSwitch.promise;
  const afterSwitch = (await runSwitch.usage('p')).agents.claude;
  assert.equal(afterSwitch.connection.scopeId, 'account-b', 'live Account B must win over future-dated Account A cache');
  assert.equal(afterSwitch.limits, null, 'Account A cached numbers must not leak to Account B after clock rollback');
  assert.equal(createUsageCache(fileSwitch).get('local:p'), null);
  assert.deepEqual(switchNotes, ['p']);

  // Subsequent Account B reading still before FUTURE (BASE+1000) is accepted and persisted.
  t.mock.timers.tick(1000);
  limitsSwitch = { claude: subscriptionLimits(account(Date.now(), 18, 'account-b', RESET_5H), 'claude-account', 120000, Date.now()) };
  assert.equal((await runSwitch.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 18);
  assert.equal(createUsageCache(fileSwitch).get('local:p').claude.connection.scopeId, 'account-b');

  // 2. Logout and Codex API switch under clock rollback override future-dated disk cache.
  const dirOut = makeDir(t), fileOut = path.join(dirOut, 'usage-cache.json');
  createUsageCache(fileOut).update('local:p', { claude: futureA, codex: futureCodex });
  const bgOut = Promise.withResolvers(), outNotes = [];
  const runOut = createNativeSessions({
    directory: dirOut, claude: makeClaudeStub(), codex: {}, emit() {},
    notifyUsageChanged: id => outNotes.push(id),
    connections: async () => { queueMicrotask(() => bgOut.resolve()); return { claude: connection(Date.now(), 'account-a', 'none'), codex: connection(Date.now(), 'codex-key', 'api') }; },
    usageInputs: async () => ({ cli, limits: {} }),
  });
  t.after(() => runOut.close());
  await runOut.usage('p');
  await bgOut.promise;
  const afterOut = await runOut.usage('p');
  assert.deepEqual([afterOut.agents.claude.connection.kind, afterOut.agents.claude.limits], ['none', null]);
  assert.deepEqual([afterOut.agents.codex.connection.kind, afterOut.agents.codex.limits], ['api', null]);
  assert.equal(createUsageCache(fileOut).get('local:p'), null);
  assert.deepEqual(outNotes, ['p']);

  // 3. Same account under clock rollback keeps cached numbers until a fresh reading arrives, then replaces them.
  const dirSame = makeDir(t), fileSame = path.join(dirSame, 'usage-cache.json');
  createUsageCache(fileSame).update('local:p', { claude: futureA });
  let limitsSame = {};
  const bgSame = Promise.withResolvers();
  const runSame = createNativeSessions({
    directory: dirSame, claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => { queueMicrotask(() => bgSame.resolve()); return { claude: connection(Date.now(), 'account-a') }; },
    usageInputs: async () => ({ cli, limits: limitsSame }),
  });
  t.after(() => runSame.close());
  assert.equal((await runSame.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 42);
  await bgSame.promise;
  assert.equal((await runSame.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 42);
  t.mock.timers.tick(1000);
  limitsSame = { claude: subscriptionLimits(account(Date.now(), 61, 'account-a', RESET_5H), 'claude-account', 120000, Date.now()) };
  assert.equal((await runSame.usage('p')).agents.claude.limits.limitsById.subscription.primary.usedPercent, 61);
  assert.equal(createUsageCache(fileSame).get('local:p').claude.limits.limitsById.subscription.primary.usedPercent, 61);
});
