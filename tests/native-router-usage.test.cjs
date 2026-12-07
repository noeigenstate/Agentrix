const { createUsageHost, createCliChecks } = require('../electron/features/agents/usage-host.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { nextPath, subscriptionLimits } = require('../electron/features/native-session/usage.cjs');
const { fromApiState } = require('../electron/features/native-session/routing.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createUsage } = require('../electron/features/claude-sdk/usage.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { agyAccountLimits } = require('../electron/features/agy-acp/usage.cjs');

for (const [agent, config, status, cli, expected] of [
  ['claude', {}, 'no_key', 'ok', ['terminal', 'no_key']],
  ['claude', {}, 'ready', 'ok', ['api', null]],
  ['claude', {}, 'budget_exhausted', 'ok', ['terminal', 'budget_exhausted']],
  ['claude', {}, 'ready', 'missing', ['terminal', 'cli_missing']],
  ['claude', {}, 'ready', 'too_old', ['terminal', 'cli_too_old']],
  ['claude', { claudePath: 'api-only' }, 'ready', 'ok', ['api', 'set_api']],
  ['claude', { claudePath: 'api-only' }, 'no_key', 'ok', [null, 'no_key']],
  ['claude', { claudePath: 'api-only' }, 'ready', 'too_old', [null, 'cli_too_old']],
  ['claude', { claudePath: 'terminal-only' }, 'no_key', 'missing', ['terminal', 'set_terminal']],
  ['claude', {}, 'rate_limited', 'ok', ['terminal', 'rate_limited']],
  ['claude', {}, 'credits_exhausted', 'ok', ['terminal', 'credits_exhausted']],
  ['claude', {}, 'invalid_key', 'ok', ['terminal', 'invalid_key']],
  ['codex', {}, null, 'ok', ['native', null]],
  ['codex', {}, null, 'missing', [null, 'cli_missing']],
  ['codex', { codexView: 'terminal' }, null, 'missing', [null, 'cli_missing']],
]) test(`next path: ${agent} ${JSON.stringify(config)} ${status} CLI ${cli}`, () => {
  assert.deepEqual(nextPath(agent, config, fromApiState({ status }), { status: cli }), { path: expected[0], reason: expected[1] });
});
test('next path: a Claude Code found but not verified reads as unverified, the way the connection test words it', () => {
  for (const reason of ['timeout', 'failed', 'unreadable']) {
    assert.deepEqual(nextPath('claude', {}, [], { status: 'missing', reason }), { path: 'terminal', reason: 'native_cli_unverified' });
  }
  assert.deepEqual(nextPath('claude', {}, [], { status: 'missing', reason: 'not_found' }), { path: 'terminal', reason: 'cli_missing' });
});

test('next path: with no CLI check given (an SSH project) the Claude Code this computer last checked is not read', () => {
  const local = [{ name: 'cli', reason: { code: 'claude.native_cli_required' } }];
  assert.deepEqual(nextPath('claude', {}, local, undefined), { path: 'api', reason: null });
  assert.deepEqual(nextPath('claude', {}, local, { status: 'ok' }), { path: 'api', reason: null }, 'the check given replaces it');
});

test('subscription limits preserve milliseconds, missing windows, credits, source and freshness', () => {
  const account = { at: 1000, source: 'fixture', limits: [{ minutes: 10080, percent: 42, resetsAt: 1234567890000 }] };
  const value = subscriptionLimits(account, 'scope', 120000, 1001);
  assert.equal(value.limitsById.subscription.primary, undefined);
  assert.deepEqual(value.limitsById.subscription.secondary, { usedPercent: 42, windowDurationMins: 10080, resetsAtMs: 1234567890000 });
  assert.equal(value.observedAtMs, 1000); assert.equal(value.source, 'fixture'); assert.equal(value.billingRoute, 'subscription');
  assert.equal(value.state, 'ready'); assert.equal(value.resetCredits, null);
  assert.equal(subscriptionLimits(account, 'scope', 120000, 121001).state, 'stale');
  assert.equal(subscriptionLimits(null, 'scope', 120000), null);
  assert.equal(subscriptionLimits({}, 'scope', 120000), null);
  assert.equal(subscriptionLimits({ resetQuery: { state: 'loading' } }, 'scope', 120000).state, 'loading');
  assert.equal(subscriptionLimits({ resetQuery: { state: 'error' } }, 'scope', 120000).state, 'error');
  assert.deepEqual(subscriptionLimits({ resets: { left: 0 } }, 'scope', 120000).resetCredits, { availableCount: 0 });
});

test('native limit events win over subscription fallback and reads leave running paths unchanged', async () => {
  let stream;
  const runtime = { facts: () => [], usage: { summary: () => ({}) }, create(spec, emit) {
    stream = createEventStream(spec, emit);
    return { async start() {}, async close() {}, snapshot: () => ({ state: 'idle' }) };
  } };
  const config = { claudePath: 'api-then-terminal', codexView: 'native', monthlyBudgetUsd: null };
  const router = createRouter({ claude: runtime, codex: runtime, settings: { get: () => config },
    resolveSpec: id => ({ terminalId: id, projectId: 'p' }), emit() {} });
  const fallback = subscriptionLimits({ limits: [{ minutes: 300, percent: 10 }] }, 'subscription', 120000);
  assert.equal(router.usage({ limits: { claude: fallback } }).agents.claude.limits.source, 'subscription');
  await router.start('t', { agent: 'claude' });
  const native = { ...fallback, source: 'native', billingRoute: 'api' };
  stream.publish('limits.updated', native);
  config.claudePath = 'terminal-only';
  const usage = router.usage({ limits: { claude: fallback } });
  assert.equal(usage.agents.claude.path, 'api'); assert.equal(usage.agents.claude.reason, null);
  assert.deepEqual(usage.agents.claude.next, { path: 'terminal', reason: 'set_terminal' });
  assert.equal(usage.agents.claude.limits.source, 'native');
  usage.agents.claude.limits.source = 'mutated';
  assert.equal(router.usage().agents.claude.limits.source, 'native');
  await router.close();
});

test('real main assembly reports terminal-only Claude subscription usage without a key or native session', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-main-usage-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const forbidden = () => assert.fail('usage read must not start an account poll, CLI session, SDK or network request');
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: forbidden };
  const at = Date.now(), reset = at + 3600000;
  const terminal = { terminalId: 't', projectId: 'p', agent: 'claude', cliActive: true, status: 'codex',
    activitySince: at, usage: { agent: 'claude', limits: [] } };
  const claudeAccounts = new Proxy({ account: { at, source: 'Claude', limits: [
    { minutes: 300, percent: 25, resetsAt: reset }, { minutes: 10080, percent: 60, resetsAt: reset + 86400000 },
  ] } }, { get: (target, key) => key in target ? target[key] : forbidden });
  const codexAccounts = new Proxy({ interval: 30000, entries: new Map([['codex-scope', { value: {
    at, source: 'Codex', limits: [{ minutes: 300, percent: 12, resetsAt: reset }], resets: { left: 2 }, resetQuery: { state: 'ready' },
  } }]]) }, { get: (target, key) => key in target ? target[key] : forbidden });
  let cli = 'ok', codexInstalled = true;
  const focused = { claude: { ...claudeAccounts.account, connection: { kind: 'subscription', active: false } },
    codex: { ...codexAccounts.entries.get('codex-scope').value, connection: { kind: 'subscription', active: false } } };
  let focusedReads = 0;
  const { adapterOf, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
  const context = { path, structuredClone, claudeAccounts, codexAccounts, sessions: new Map([['t', terminal]]),
    projectAccounts: { snapshot: id => id === 'p' ? focused : null, read: async () => { focusedReads++; } },
    shellPathReady: Promise.resolve(), createTerminalEnvironment: () => ({}), withoutAppImage: value => value, process: { env: {} },
    store: { projects: [{ id: 'p', kind: 'local' }], findTerminal: () => ({ project: { id: 'p', kind: 'local' }, record: { restore: {} } }) },
    randomUUID: require('node:crypto').randomUUID, queueMicrotask, wholeThread: require('../electron/terminal-title.cjs').wholeThread,
    app: { getPath: () => directory, isPackaged: false, on() {} }, subscriptionLimits, createNativeSessions, registerClaudeWorker,
    legacyRestoreAgent,
    adapterOf: id => ({ ...adapterOf(id), native: { load: () => id === 'claude'
      ? options => createClaudeRuntime({ ...options, request: forbidden, resolveExecutable: forbidden, inspectCli: forbidden })
      : () => ({ create: forbidden }) } }),
    createSdkLoader: () => forbidden, inspectClaudeExecutable: async () => ({ status: cli }), netRequest: () => forbidden, electronNet: {},
    codexExecutable: async () => codexInstalled ? 'fixture-codex' : null,
    generatedImages: { render: forbidden, settle: forbidden }, nativeSpec: forbidden, quitting: false, send() {}, scheduleState() {}, t: value => value,
    safeStorage,
    loadTeamLocator: () => ({ locateTeam: forbidden }),
    loadDispatchRegistration: () => require('../electron/features/agents/dispatch-registration.cjs'),
    loadDispatchControl: async () => ({ createDispatchControl: () => ({
      listen: async () => ({ address: 'fixture-control' }), onRequest() {},
    }) }),
  };
  // Main's worker terminals: no terminal lead here starts one.
  context.workerTerminals = null;
  vm.createContext(context);
  context.structuredEvent = createShellEvents(context).structuredEvent;
  context.localClaudeMeters = createUsageHost(context).localClaudeMeters;
  const { checkClaude } = createCliChecks({ ...context, claudeLocator: { peek: () => null }, get claudeRuntime() { return context.claudeRuntime; } });
  context.checkClaude = checkClaude;
  // Execute the actual main composition and callbacks; substitute only dynamic module loading at the process boundary.
  defineMain(context, 'readNativeConnections', 'liveHost', 'dispatchReading', 'readNativeSubscriptionLimits', 'readNativeUsageInputs', 'connectionSpec',
    'nativeEnvironment', 'localSwitchSessions', 'observeSwitchTerminal', 'retainAgentState', 'prepareSwitchTerminal', 'retireTerminal', 'activateNative');
  const nativeHost = createNativeHost(context);
  await nativeHost.initializeNativeSessions();
  t.after(() => context.nativeSessions.close());
  const handlers = new Map(); context.nativeSessions.register((name, handle) => handlers.set(name, handle));
  const usage = id => handlers.get('native:usage')(id);
  let value = await usage();
  assert.equal(context.nativeSessions.has('t'), false);
  assert.equal(value.agents.claude.path, null); assert.equal(value.lastSwitch, undefined);
  assert.deepEqual(value.agents.claude.next, { path: 'terminal', reason: 'no_key' });
  assert.equal(value.agents.claude.connection.kind, 'subscription');
  assert.equal(value.agents.claude.limits.source, 'Claude'); assert.equal(value.agents.claude.limits.observedAtMs, at);
  assert.equal(value.agents.claude.limits.state, 'ready');
  assert.equal(value.agents.claude.limits.limitsById.subscription.primary.resetsAtMs, reset);
  assert.equal(value.agents.claude.limits.limitsById.subscription.secondary.usedPercent, 60);
  assert.equal(value.agents.codex.limits.limitsById.subscription.primary.usedPercent, 12);
  assert.equal(value.agents.codex.limits.resetCredits.availableCount, 2);
  assert.equal(value.apiRecords, false); assert.equal(value.todayUsdMicros, null); assert.equal(value.monthUsdMicros, null);
  const fakeKey = 'sk-ant-api03-fixture-only-never-real';
  handlers.get('native:key-save')(fakeKey);
  value = await usage();
  assert.deepEqual(value.agents.claude.next, { path: 'api', reason: null });
  assert.equal(value.agents.claude.path, null); assert.equal(value.agents.claude.connection.kind, 'subscription');
  assert.equal(value.apiRecords, false); assert.ok(!JSON.stringify(value).includes(fakeKey));
  cli = 'too_old'; assert.equal((await usage()).agents.claude.next.reason, 'cli_too_old');
  cli = 'missing'; assert.equal((await usage()).agents.claude.next.reason, 'cli_missing');
  codexInstalled = false; assert.equal((await usage()).agents.codex.next.reason, 'cli_missing');
  cli = 'ok';
  handlers.get('native:settings-set')({ claudePath: 'terminal-only' });
  value = await usage();
  assert.equal(value.agents.claude.next.reason, 'set_terminal'); assert.equal(value.agents.codex.next.path, null);
  assert.equal(value.agents.codex.next.reason, 'cli_missing');
  claudeAccounts.account.limits[0].percent = 30;
  assert.equal((await usage()).agents.claude.limits.limitsById.subscription.primary.usedPercent, 30, 'reads use the latest held observation');
  claudeAccounts.account = null; codexAccounts.entries.clear();
  value = await usage();
  assert.equal(value.agents.claude.limits.limitsById.subscription.primary.usedPercent, 30);
  assert.equal(value.agents.codex.limits.limitsById.subscription.primary.usedPercent, 12);
  terminal.usage = { agent: 'claude', limits: [{ minutes: 300, percent: 33, resetsAt: reset }], limitsAt: at, limitsFrom: 'Claude Code' };
  value = await usage();
  assert.equal(value.agents.claude.limits.source, 'Claude Code'); assert.equal(value.agents.claude.limits.limitsById.subscription.primary.usedPercent, 33);
  context.sessions.clear();
  value = await usage('p');
  assert.equal(focusedReads, 1);
  for (const agent of ['claude', 'codex']) {
    assert.equal(value.agents[agent].connection.kind, 'subscription');
    assert.equal(value.agents[agent].connection.active, false);
    assert.equal(value.agents[agent].path, null);
    assert.equal(value.agents[agent].limits.state, 'ready');
  }
  assert.equal(value.agents.codex.limits.limitsById.subscription.primary.usedPercent, 12);
});

test('API records distinguish an empty ledger from zero spend and survive reload', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-usage-records-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'usage.json');
  const usage = createUsage({ file });
  assert.equal(usage.summary().apiRecords, false); assert.equal(usage.summary().todayUsdMicros, null);
  usage.record('fixture-session', { uuid: 'result', total_cost_usd: 0 });
  assert.equal(usage.summary().apiRecords, true); assert.equal(usage.summary().todayUsdMicros, 0);
  assert.equal(createUsage({ file }).summary().apiRecords, true);
});

test('focused native usage returns agy quota and records only readable agy windows in the same account scope', async () => {
  const project = { id: 'p', kind: 'local' }, remote = { id: 'ssh', kind: 'ssh' }, env = { HOME: 'fixture' };
  const at = Date.now(), resetsAt = at + 3600000;
  const claude = { at, limits: [{ minutes: 300, percent: 12, resetsAt }] };
  const codex = { at, limits: [{ minutes: 10080, percent: 34, resetsAt }], resets: { left: 2 } };
  const readable = { at, limits: [
    { id: '3p', minutes: 300, percent: 75, resetsAt }, { id: 'gemini', minutes: 300, percent: 0, resetsAt },
    { id: '3p', minutes: 10080, percent: 60, resetsAt }, { id: 'gemini', minutes: 10080, percent: 45, resetsAt },
  ], connection: { kind: 'subscription', observedAt: at } };
  const unavailable = { at: at + 1, limits: [], connection: { kind: 'unknown', observedAt: at + 1 } };
  let agy = readable, focused;
  const records = [];
  const deps = { shellPathReady: Promise.resolve(), store: { projects: [project, remote] },
    checkClaude: async () => ({ status: 'ok' }), codexExecutable: async () => 'fixture-codex', nativeEnvironment: () => env,
    projectAccounts: {
      snapshot: id => id === project.id ? { claude, codex } : null,
      focusedLimits: id => id === focused ? { agy: agyAccountLimits(agy) } : {},
      read: async (entry, options) => {
        assert.equal(entry, project);
        assert.equal(options.env, env);
        focused = entry.id;
        return { claude, codex, agy };
      },
    },
    codexAccounts: { interval: 30000 }, localClaudeMeters: () => [], dispatchReading: () => null,
    dashboard: { quota: (...args) => records.push(args) },
    quotaScope: (provider, entry, session) => {
      assert.equal(provider, 'agy'); assert.equal(entry, project); assert.equal(session.usageEnv, env);
      return 'focused-scope';
    },
  };
  const { readNativeSubscriptionLimits, readNativeUsageInputs } = createHostInputs(deps);
  deps.readNativeSubscriptionLimits = readNativeSubscriptionLimits;
  assert.equal(readNativeSubscriptionLimits(project.id).agy, null);
  const { limits } = await readNativeUsageInputs(project.id);
  assert.deepEqual(limits.claude, subscriptionLimits(claude, 'claude-account', 120000));
  assert.deepEqual(limits.codex, subscriptionLimits(codex, 'codex-account', 60000));
  assert.deepEqual(limits.agy, agyAccountLimits(readable));
  assert.equal(limits.agy.accountConnection, readable.connection);
  assert.deepEqual(records, [['agy', readable.limits, 'focused-scope']]);
  assert.equal((await readNativeUsageInputs(remote.id)).limits.agy, null);

  agy = unavailable;
  const refreshed = (await readNativeUsageInputs(project.id)).limits.agy;
  assert.equal(refreshed.state, 'unavailable');
  assert.deepEqual(refreshed.limitsById, {});
  assert.equal(records.length, 1);
});

// The checks before the account read can take long (a cold CLI, a slow PATH); the order is driven by the check's own promise.
test('a quit that starts while the usage checks run blocks the account read', async () => {
  let check = Promise.withResolvers();
  const project = { id: 'p', kind: 'local' }, reads = [];
  const deps = { quitting: false, shellPathReady: Promise.resolve(), store: { projects: [project] },
    checkClaude: () => check.promise, codexExecutable: async () => 'fixture-codex',
    projectAccounts: { read: async (...args) => { reads.push(args); } }, nativeEnvironment: () => ({}), readNativeSubscriptionLimits: () => ({}) };
  const pending = createHostInputs(deps).readNativeUsageInputs('p');
  deps.quitting = true;
  check.resolve({ status: 'ok' });
  assert.deepEqual((await pending).cli, { claude: { status: 'ok' }, codex: { status: 'ok' } });
  assert.equal(reads.length, 0, 'a quit that began during the checks stops the account read');
  deps.quitting = false; check = Promise.withResolvers();
  const reading = createHostInputs(deps).readNativeUsageInputs('p');
  check.resolve({ status: 'ok' }); await reading;
  assert.equal(reads.length, 1, 'without a quit the same checks lead to the read');
});

test('project usage returns held windows while refresh is pending and tells only that project when they change', async () => {
  const refresh = Promise.withResolvers(), event = Promise.withResolvers();
  const project = { id: 'p', kind: 'local' }, at = Date.now();
  const reading = percent => subscriptionLimits({ at, limits: [{ minutes: 300, percent, resetsAt: at + 3600000 }] }, 'fixture', 60000, at);
  let limits = { codex: reading(15) };
  const deps = { store: { projects: [project] }, nativeEnvironment: () => ({}),
    checkClaude: async () => ({ status: 'missing' }), codexExecutable: async () => 'fixture-codex',
    readNativeSubscriptionLimits: () => limits, send: (...args) => event.resolve(args),
    projectAccounts: { read: async (_project, { onCached }) => { onCached(); await refresh.promise; return {}; } } };
  const initial = await createHostInputs(deps).readNativeUsageInputs(project.id);
  assert.equal(initial.limits.codex.limitsById.subscription.primary.usedPercent, 15);
  limits = { codex: reading(27) };
  refresh.resolve();
  assert.deepEqual(await event.promise, ['agents:usage-changed', { projectId: project.id }]);
});
