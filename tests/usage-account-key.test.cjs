require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { ACCOUNT_KEY_FILE } = require('../electron/features/agents/account-key.cjs');
const { readClaudeAccountCache, configureAccountKey } = require('../electron/features/agents/agent-usage.cjs');
const { CodexAccountUsage, readCodexAccount, accountScopeId } = require('../electron/features/agents/codex-account-usage.cjs');
const { createCodexServices } = require('../electron/features/agents/usage-host.cjs');
const { agentEnvironment } = require('../electron/features/agent-projection/env.cjs');
const { workerEnvironment } = require('../electron/features/codex-app-server/environment.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createProjectAccounts } = require('../electron/features/native-session/project-accounts.cjs');
const { createUsageCache } = require('../electron/features/native-session/usage-cache.cjs');
const { subscriptionLimits } = require('../electron/features/native-session/usage.cjs');

const HOUR = 3600000;
const BASE = Date.UTC(2026, 11, 20, 18, 0, 0);
const RESET_5H = BASE + 5 * HOUR;
const RESET_7D = BASE + 4 * 24 * HOUR;
const CODEX_A = { type: 'chatgpt', id: 'codex-id-a', accountId: 'acct-a', email: 'alpha@example.invalid' };
const CODEX_B = { type: 'chatgpt', id: 'codex-id-b', accountId: 'acct-b', email: 'beta@example.invalid' };
const CLAUDE_A = { accountUuid: 'claude-uuid-a', organizationUuid: 'org-a', emailAddress: 'alpha@example.invalid', billingType: 'stripe_subscription' };
const CLAUDE_B = { accountUuid: 'claude-uuid-b', organizationUuid: 'org-b', emailAddress: 'beta@example.invalid', billingType: 'stripe_subscription' };

function makeDir(t, prefix = 'agx-account-key-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Fresh instances of the account-key modules with zero shared in-memory state, simulating a process restart.
function loadFreshAgents() {
  const codex = loadWithStubs(require.resolve('../electron/features/agents/codex-account-usage.cjs'), (name, load) => load(name));
  const accountKey = loadWithStubs(require.resolve('../electron/features/agents/account-key.cjs'),
    (name, load) => name === './codex-account-usage.cjs' ? codex : load(name));
  const usage = loadWithStubs(require.resolve('../electron/features/agents/agent-usage.cjs'),
    (name, load) => name === './account-key.cjs' ? accountKey : load(name));
  const codexAccount = loadWithStubs(require.resolve('../electron/features/codex-app-server/account.cjs'),
    (name, load) => name === '../agents/codex-account-usage.cjs' ? codex : load(name));
  const loadDispatchControl = () => loadWithStubs(require.resolve('../electron/features/agents/dispatch-control.cjs'),
    (name, load) => name === './codex-account-usage.cjs' ? codex : load(name));
  return { codex, accountKey, usage, codexAccount, loadDispatchControl };
}

function fakeCodexRead(readCodexFn, getReply) {
  return options => readCodexFn({
    ...options,
    executable: 'fake-codex',
    launch() {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      const send = frame => child.stdout.write(JSON.stringify(frame) + '\n');
      child.stdin = new Writable({
        write(data, _enc, done) {
          const { id, method } = JSON.parse(data);
          if (method === 'initialize') queueMicrotask(() => send({ id, result: {} }));
          else if (method === 'account/read') queueMicrotask(() => send({ id, result: { account: getReply().account } }));
          else if (method === 'account/rateLimits/read') {
            const reply = getReply();
            queueMicrotask(() => send(reply.rateLimitsError
              ? { id, error: { code: -32000, message: 'unavailable' } }
              : { id, result: reply.rateLimits }));
          }
          done();
        },
      });
      return child;
    },
    stop: child => { child?.stdin?.destroy(); child?.stdout?.destroy(); },
  });
}

function makeClaudeStub() {
  return {
    facts: () => [],
    route: () => ({ billing: 'subscription', refusal: null, choice: 'subscription' }),
    credentials: { save() { return { saved: true }; }, clear() { return { saved: false }; } },
    usage: { summary: () => ({}) },
  };
}

const writeClaudeConfig = (dir, payload) => fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify(payload), { mode: 0o600 });
const codexReplyOf = (account, percent, left = null) => ({
  account,
  rateLimits: {
    rateLimitsByLimitId: { codex: { primary: { usedPercent: percent, windowDurationMins: 300, resetsAt: RESET_5H / 1000 } } },
    ...(left != null ? { rateLimitResetCredits: { availableCount: left } } : {}),
  },
});
const claudeReady = (percent, weekly = null) => ({
  state: 'ready',
  account: {
    at: Date.now(), source: 'Claude',
    limits: [{ minutes: 300, percent, resetsAt: RESET_5H }, ...(weekly == null ? [] : [{ minutes: 10080, percent: weekly, resetsAt: RESET_7D }])],
  },
});

function startRuntimeSession(t, { userData, claudeDir, projectDir, getCodexReply, getClaudeDirect }) {
  const fresh = loadFreshAgents();
  fresh.usage.configureAccountKey(userData);
  const project = { id: 'p', kind: 'local', path: projectDir };
  const codexService = new fresh.codex.CodexAccountUsage({
    scope: async () => null, interval: 30000, read: fakeCodexRead(fresh.codex.readCodexAccount, getCodexReply),
  });
  const env = { CLAUDE_CONFIG_DIR: claudeDir, CODEX_HOME: path.join(projectDir, 'codex-home'), HOME: projectDir, USERPROFILE: projectDir };
  const projectAccounts = createProjectAccounts({
    codex: codexService, readClaude: fresh.usage.readClaudeAccountCache, readClaudeUsage: getClaudeDirect,
  });
  let onNotify = null, usageRuns = 0, onUsageDone = null;
  const deps = {
    shellPathReady: Promise.resolve(), sessions: new Map(), store: { projects: [project] },
    projectAccounts, codexAccounts: codexService, claudeAccounts: { account: null },
    checkClaude: async () => ({ status: 'ok' }), codexExecutable: async () => 'fake-codex',
    dispatchReading: () => null, dashboard: { quota() {} }, quotaScope: () => 'fixture',
    send: (channel, payload) => { if (channel === 'agents:usage-changed') onNotify?.(payload); },
  };
  Object.assign(deps, createHostInputs(deps), { nativeEnvironment: () => env });
  const baseUsageInputs = deps.readNativeUsageInputs;
  const usageInputs = async projectId => {
    try { return await baseUsageInputs(projectId); } finally { onUsageDone?.(++usageRuns); }
  };
  usageInputs.notify = baseUsageInputs.notify;
  const native = createNativeSessions({
    directory: path.join(userData, 'native-session'), claude: makeClaudeStub(), codex: {},
    validateProject: () => project, emit() {}, connections: deps.readNativeConnections, usageInputs,
  });
  const close = async () => { await projectAccounts.close(); codexService.dispose(); await native.close(); };
  t.after(close);
  return {
    fresh, native, close,
    nextNotify: () => new Promise(resolve => { onNotify = value => { onNotify = null; resolve(value); }; }),
    nextUsageDone: () => new Promise(resolve => {
      const target = usageRuns + 1;
      onUsageDone = n => { if (n >= target) { onUsageDone = null; resolve(); } };
    }),
  };
}

async function seedProfile(t, { claudePercent = 33, claudeWeekly = null, codexPercent = 44, codexLeft = null } = {}) {
  const userData = makeDir(t, 'agx-case-data-'), claudeDir = makeDir(t, 'agx-case-claude-'), projectDir = makeDir(t, 'agx-case-proj-');
  writeClaudeConfig(claudeDir, { numStartups: 2, oauthAccount: CLAUDE_A });
  const run = startRuntimeSession(t, {
    userData, claudeDir, projectDir,
    getCodexReply: () => codexReplyOf(CODEX_A, codexPercent, codexLeft),
    getClaudeDirect: async () => claudeReady(claudePercent, claudeWeekly),
  });
  const notified = run.nextNotify();
  await run.native.usage('p');
  await notified;
  const seeded = await run.native.usage('p');
  await run.close();
  return { userData, claudeDir, projectDir, cacheFile: path.join(userData, 'native-session', 'usage-cache.json'), seeded };
}

test('persisted account key keeps scopeIds stable across restarts, isolates userData directories and never leaks to logs, env or SSH', async t => {
  const logs = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args));
  const dirA = makeDir(t, 'agx-key-a-'), dirB = makeDir(t, 'agx-key-b-'), claudeDir = makeDir(t, 'agx-claude-');
  writeClaudeConfig(claudeDir, { oauthAccount: CLAUDE_A });
  const env = { CLAUDE_CONFIG_DIR: claudeDir };

  const run1 = loadFreshAgents();
  assert.equal(run1.usage.configureAccountKey(dirA), undefined, 'configureAccountKey does not return raw key material');
  const keyFileA = path.join(dirA, ACCOUNT_KEY_FILE), rawKeyA = fs.readFileSync(keyFileA, 'utf8');
  assert.match(rawKeyA, /^[a-f\d]{64}$/);
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyFileA).mode & 0o777, 0o600);
  const claude1 = await run1.usage.readClaudeAccountCache(env);
  const codex1 = run1.codexAccount.accountConnection({ account: CODEX_A }, 1000);

  // Simulated restart in the same userData directory reuses the key and produces identical scopeIds.
  const run2 = loadFreshAgents();
  run2.usage.configureAccountKey(dirA);
  assert.equal(fs.readFileSync(keyFileA, 'utf8'), rawKeyA);
  assert.equal((await run2.usage.readClaudeAccountCache(env)).connection.scopeId, claude1.connection.scopeId);
  assert.equal(run2.codexAccount.accountConnection({ account: CODEX_A }, 2000).scopeId, codex1.scopeId);
  assert.equal(run2.codex.accountScopeId(CODEX_A), codex1.scopeId);

  // Different userData directory gets its own independent key and different scopeIds.
  const runB = loadFreshAgents();
  runB.usage.configureAccountKey(dirB);
  assert.notEqual(fs.readFileSync(path.join(dirB, ACCOUNT_KEY_FILE), 'utf8'), rawKeyA);
  assert.notEqual((await runB.usage.readClaudeAccountCache(env)).connection.scopeId, claude1.connection.scopeId);
  assert.notEqual(runB.codex.accountScopeId(CODEX_A), codex1.scopeId);

  // Local dispatch control sends only the Codex-derived key to local runs and never to SSH runs.
  const { createDispatchControl } = run2.loadDispatchControl();
  const control = createDispatchControl({
    resolveRun: auth => ({ runId: auth.runId, projectId: 't', cwd: os.tmpdir(), allow: [], local: auth.capability === 'local' }),
  });
  const { address } = await control.listen();
  t.after(() => control.close());
  const registered = [];
  for (const capability of ['local', 'ssh']) {
    const socket = net.connect(address);
    socket.on('data', chunk => { registered.push(JSON.parse(chunk.toString().trim())); socket.destroy(); });
    socket.once('connect', () => socket.write(JSON.stringify({ v: 1, type: 'register', runId: capability, projectId: 't', sessionKey: 'k', capability }) + '\n'));
    await new Promise(resolve => socket.once('close', resolve));
  }
  const localReg = registered.find(item => item.runId === 'local');
  assert.match(localReg.accountKey, /^[a-f\d]{64}$/);
  assert.notEqual(localReg.accountKey, rawKeyA);
  assert.equal(run2.codex.accountScopeId(CODEX_A, localReg.accountKey), codex1.scopeId);
  assert.equal(registered.find(item => item.runId === 'ssh').accountKey, undefined);

  const envDump = JSON.stringify([process.env, agentEnvironment(process.env), workerEnvironment(process.env)]);
  assert.ok(!envDump.includes(rawKeyA) && !envDump.includes(localReg.accountKey));
  let wiredDir = null;
  createCodexServices({
    path, os, app: { getPath: () => dirA }, createCodexLocator: () => ({}), CodexAccountUsage: class {},
    createProjectAccounts: () => ({ read: async () => ({}), snapshot: () => ({}), close() {} }),
    adapterOf: () => ({ manifest: { id: 'codex' }, usage: {} }), agents: { installers: new Map() },
    configureAccountKey: dir => { wiredDir = dir; }, env: {},
  });
  assert.equal(wiredDir, dirA);
  assert.deepEqual(logs, []);
});

test('corrupt, missing, symlinked or non-owner-only key files regenerate silently with owner-only mode', async t => {
  const logs = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args));
  const dir = makeDir(t, 'agx-key-corrupt-'), claudeDir = makeDir(t, 'agx-claude-corrupt-');
  writeClaudeConfig(claudeDir, { oauthAccount: CLAUDE_A });
  const keyFile = path.join(dir, ACCOUNT_KEY_FILE);

  const initial = loadFreshAgents();
  initial.usage.configureAccountKey(dir);
  const originalKey = fs.readFileSync(keyFile, 'utf8');
  const originalScope = (await initial.usage.readClaudeAccountCache({ CLAUDE_CONFIG_DIR: claudeDir })).connection.scopeId;

  for (const broken of ['missing', '', 'abcd', 'z'.repeat(64), `${originalKey}\n`, JSON.stringify({ key: originalKey }), 'a'.repeat(256)]) {
    if (broken === 'missing') fs.rmSync(keyFile, { force: true });
    else fs.writeFileSync(keyFile, broken, { mode: 0o600 });
    const next = loadFreshAgents();
    next.usage.configureAccountKey(dir);
    const regenerated = fs.readFileSync(keyFile, 'utf8');
    assert.match(regenerated, /^[a-f\d]{64}$/);
    assert.notEqual(regenerated, originalKey);
    assert.notEqual((await next.usage.readClaudeAccountCache({ CLAUDE_CONFIG_DIR: claudeDir })).connection.scopeId, originalScope);
  }

  fs.rmSync(keyFile, { force: true });
  fs.mkdirSync(keyFile);
  const blocked = loadFreshAgents();
  blocked.usage.configureAccountKey(dir);
  assert.match(blocked.codex.accountScopeId(CODEX_A), /^[a-f\d]{64}$/);
  fs.rmdirSync(keyFile);

  // Cross-platform POSIX permission, owner and symlink checks via injected fs & platform.
  for (const badStat of [
    { isFile: () => true, size: 64, uid: 1000, mode: 0o100644, dev: 1, ino: 1 },
    { isFile: () => true, size: 64, uid: 2000, mode: 0o100600, dev: 1, ino: 1 },
    { isFile: () => false, size: 64, uid: 1000, mode: 0o100600, dev: 1, ino: 1 },
  ]) {
    let writtenKey = null, writeMode = null, chmodMode = null, renamedTo = null, codexAssigned = null;
    const files = {
      lstatSync: () => badStat,
      openSync: () => assert.fail('unsafe stat must be rejected before open'),
      mkdirSync() {},
      writeFileSync(_tmp, data, opts) { writtenKey = data; writeMode = opts.mode; },
      chmodSync(_tmp, mode) { chmodMode = mode; },
      renameSync(_tmp, target) { renamedTo = target; },
      rmSync() {},
    };
    loadFreshAgents().accountKey.configureAccountKey('/fake/userData', {
      files, platform: 'linux', uid: 1000, setCodexKey: key => { codexAssigned = key; },
    });
    assert.match(writtenKey, /^[a-f\d]{64}$/);
    assert.deepEqual([writeMode, chmodMode, renamedTo], [0o600, 0o600, path.join('/fake/userData', ACCOUNT_KEY_FILE)]);
    assert.match(codexAssigned, /^[a-f\d]{64}$/);
  }
  assert.deepEqual(logs, []);
});

test('end-to-end: write cache, simulate restart, receive connection-only result keeping numbers, then replace with real reading', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const { userData, claudeDir, projectDir, cacheFile, seeded } = await seedProfile(t, {
    claudePercent: 35, claudeWeekly: 12, codexPercent: 48, codexLeft: 2,
  });
  assert.equal(seeded.agents.claude.limits.limitsById.subscription.primary.usedPercent, 35);
  assert.equal(seeded.agents.codex.limits.limitsById.subscription.primary.usedPercent, 48);
  const rawKey = fs.readFileSync(path.join(userData, ACCOUNT_KEY_FILE), 'utf8');
  const rawCache = fs.readFileSync(cacheFile, 'utf8');
  assert.ok(!rawCache.includes(rawKey) && !rawCache.includes('alpha@example.invalid') && !rawCache.includes('claude-uuid-a'));

  // Simulate restart 5 minutes later; first refresh returns connections only and NO numeric quotas.
  t.mock.timers.tick(5 * 60000);
  const connectionDone = { claude: Promise.withResolvers(), codex: Promise.withResolvers() };
  let phase = 'connection-only';
  let codexReply = { account: CODEX_A, rateLimitsError: true };
  const run2 = startRuntimeSession(t, {
    userData, claudeDir, projectDir,
    getCodexReply: () => { if (phase === 'connection-only') connectionDone.codex.resolve(); return codexReply; },
    getClaudeDirect: async () => {
      if (phase === 'connection-only') { connectionDone.claude.resolve(); return { state: 'error', reason: 'timeout' }; }
      return claudeReady(52, 15);
    },
  });

  const firstRefreshDone = run2.nextUsageDone();
  const hydrated = await run2.native.usage('p');
  assert.equal(hydrated.agents.claude.limits.limitsById.subscription.primary.usedPercent, 35);
  assert.equal(hydrated.agents.claude.limits.state, 'stale');
  assert.equal(hydrated.agents.codex.limits.limitsById.subscription.primary.usedPercent, 48);

  await Promise.all([connectionDone.claude.promise, connectionDone.codex.promise, firstRefreshDone]);
  const kept = await run2.native.usage('p');
  assert.equal(kept.agents.claude.limits.limitsById.subscription.primary.usedPercent, 35);
  assert.equal(kept.agents.claude.limits.limitsById.subscription.secondary.usedPercent, 12);
  assert.equal(kept.agents.codex.limits.limitsById.subscription.primary.usedPercent, 48);
  assert.equal(kept.agents.codex.limits.resetCredits.availableCount, 2);
  assert.ok(createUsageCache(cacheFile).get('local:p')?.claude && createUsageCache(cacheFile).get('local:p')?.codex);

  // Real numeric readings arrive and replace the cached numbers.
  t.mock.timers.tick(5 * 60000);
  phase = 'real-numbers';
  codexReply = codexReplyOf(CODEX_A, 61, 1);
  const bothUpdated = run2.nextNotify();
  await run2.native.usage('p');
  await bothUpdated;
  const fresh = await run2.native.usage('p');
  assert.deepEqual([fresh.agents.claude.limits.state, fresh.agents.claude.limits.limitsById.subscription.primary.usedPercent,
    fresh.agents.claude.limits.limitsById.subscription.secondary.usedPercent], ['ready', 52, 15]);
  assert.deepEqual([fresh.agents.codex.limits.state, fresh.agents.codex.limits.limitsById.subscription.primary.usedPercent,
    fresh.agents.codex.limits.resetCredits.availableCount], ['ready', 61, 1]);
  await run2.close();
  assert.equal(createUsageCache(cacheFile).get('local:p').claude.limits.limitsById.subscription.primary.usedPercent, 52);
  assert.equal(createUsageCache(cacheFile).get('local:p').codex.limits.limitsById.subscription.primary.usedPercent, 61);
});

test('after restart, real account switch, logout and lost or corrupt key still clear cached numbers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });

  const cases = [
    {
      name: 'switch',
      mutate: s => writeClaudeConfig(s.claudeDir, { numStartups: 2, oauthAccount: CLAUDE_B }),
      codex: { account: CODEX_B, rateLimitsError: true },
      claude: { state: 'error', reason: 'timeout' },
    },
    {
      name: 'logout-null',
      mutate: s => writeClaudeConfig(s.claudeDir, { numStartups: 2, oauthAccount: null }),
      codex: { account: null },
      claude: { state: 'skipped', reason: 'credentials' },
    },
    {
      name: 'logout-removed',
      mutate: s => writeClaudeConfig(s.claudeDir, { numStartups: 2 }),
      codex: { account: null },
      claude: { state: 'skipped', reason: 'credentials' },
    },
    {
      name: 'corrupt-key',
      mutate: s => fs.writeFileSync(path.join(s.userData, ACCOUNT_KEY_FILE), 'corrupt-key', { mode: 0o600 }),
      codex: { account: CODEX_A, rateLimitsError: true },
      claude: { state: 'error', reason: 'timeout' },
    },
  ];
  for (const item of cases) {
    const profile = await seedProfile(t);
    t.mock.timers.tick(60000);
    item.mutate(profile);
    const run = startRuntimeSession(t, { ...profile, getCodexReply: () => item.codex, getClaudeDirect: async () => item.claude });
    const notified = run.nextNotify();
    await run.native.usage('p');
    await notified;
    const after = await run.native.usage('p');
    assert.deepEqual(after.agents.claude.limits?.limitsById ?? {}, {}, `${item.name}: claude cleared`);
    assert.deepEqual(after.agents.codex.limits?.limitsById ?? {}, {}, `${item.name}: codex cleared`);
    await run.close();
    assert.equal(createUsageCache(profile.cacheFile).get('local:p'), null, `${item.name}: disk cache cleared`);
  }
});

test('cached live Codex session limits with subscription connection survive a post-restart connection-only read', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: BASE });
  const liveDir = makeDir(t, 'agx-live-codex-');
  configureAccountKey(liveDir);
  const scopeId = accountScopeId(CODEX_A);
  createUsageCache(path.join(liveDir, 'native-session', 'usage-cache.json')).update('local:p', {
    codex: {
      connection: { kind: 'subscription', source: 'codex-app-server account/read', observedAt: BASE, scopeId },
      limits: {
        scopeId: 'session-1', billingRoute: 'unknown', observedAtMs: BASE, state: 'ready', source: 'codex-app-server',
        limitsById: { codex: { primary: { usedPercent: 41, windowDurationMins: 300, resetsAtMs: RESET_5H } } },
        resetCredits: null,
      },
    },
  });
  t.mock.timers.tick(60000);
  const conn = { kind: 'subscription', observedAt: Date.now(), scopeId, source: 'codex-account-usage account/read', active: false };
  const failedSub = subscriptionLimits({ resets: null, resetQuery: { state: 'error', reason: 'timeout' }, connection: conn }, 'codex-account', 60000, Date.now());
  const bgDone = Promise.withResolvers();
  const native = createNativeSessions({
    directory: path.join(liveDir, 'native-session'), claude: makeClaudeStub(), codex: {}, emit() {},
    connections: async () => ({ codex: conn }),
    usageInputs: async () => { bgDone.resolve(); return { cli: { claude: { status: 'missing' }, codex: { status: 'ok' } }, limits: { codex: failedSub } }; },
  });
  t.after(() => native.close());
  assert.equal((await native.usage('p')).agents.codex.limits.limitsById.codex.primary.usedPercent, 41);
  await bgDone.promise;
  assert.equal((await native.usage('p')).agents.codex.limits.limitsById.codex.primary.usedPercent, 41);
  assert.equal(typeof readClaudeAccountCache, 'function');
  assert.equal(typeof CodexAccountUsage, 'function');
  assert.equal(typeof readCodexAccount, 'function');
});
