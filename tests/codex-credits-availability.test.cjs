const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountResult, CodexAccountUsage } = require('../electron/features/agents/codex-account-usage.cjs');
const { retainAccount, retainLimits } = require('../electron/features/agents/usage-observation.cjs');
const { dispatchAccount, validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { mergeLimits, restrictedLimits } = require('../electron/features/codex-app-server/account.cjs');
const { subscriptionLimits } = require('../electron/features/native-session/usage.cjs');
const { createServiceRunner, createCooldownObserver, isQuotaExhausted, isUsingCredits } = require('../electron/features/native-session/service-runner.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');

const NOW = 1_796_566_400_000;
const RESET_SEC = Math.floor((NOW + 5 * 86_400_000) / 1000);
const RESET_MS = RESET_SEC * 1000;

function codexPayload(overrides = {}) {
  const bucket = {
    limitId: 'codex',
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: Math.floor((NOW + 3600_000) / 1000) },
    secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: RESET_SEC },
    credits: { hasCredits: true, unlimited: false, balance: '44859.6458790000' },
    spendControlReached: false,
    rateLimitReachedType: 'rate_limit_reached',
    ...overrides.bucket,
  };
  return {
    ordinaryUsageAllowed: false,
    rateLimits: bucket,
    rateLimitsByLimitId: { codex: bucket },
    rateLimitResetCredits: { availableCount: 1 },
    ...overrides.top,
  };
}

function makeRunner(quota, extra = {}) {
  let called = 0;
  const runner = createServiceRunner({
    now: () => NOW,
    getAccountState: () => ({ loggedIn: true, billingPath: 'subscription' }),
    getQuotaState: () => quota,
    routing: { memorySeat: () => ({ enabled: true, chain: [{ agent: 'codex', model: 'gpt-6.2-sol', effort: 'low', fast: false }] }) },
    caller: { async call() { called++; return { ok: true, text: 'ok', observedModel: 'gpt-6.2-sol', durationMs: 10 }; } },
    ...extra,
  });
  return { runner, calls: () => called };
}

test('Codex window exhausted with available credits stays available and reports usingCredits', async () => {
  const account = { ...accountResult(codexPayload(), NOW), connection: { kind: 'subscription', observedAt: NOW, scopeId: 'acct-1' } };
  const limits = subscriptionLimits(account, 'codex-account', 60_000, NOW);
  assert.equal(limits.ordinaryUsageAllowed, false);
  assert.deepEqual(limits.credits, { hasCredits: true, unlimited: false, balance: '44859.6458790000' });
  assert.equal(limits.spendControlReached, false);
  assert.equal(limits.usingCredits, true);
  assert.equal(isQuotaExhausted(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), null);
  assert.equal(isUsingCredits(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), true);

  const { runner, calls } = makeRunner(limits);
  assert.deepEqual(runner.presence({ agent: 'codex', model: 'gpt-6.2-sol' }), { state: 'online', usingCredits: true });
  const call = await runner.runMemoryCall({ projectId: 'p1', prompt: 'hi' });
  assert.equal(call.ok, true);
  assert.equal(calls(), 1);

  // Unlimited credits also keep Codex available.
  const unlimitedLimits = subscriptionLimits({
    ...accountResult(codexPayload({ bucket: { credits: { hasCredits: false, unlimited: true, balance: null } } }), NOW),
    connection: account.connection,
  }, 'codex-account', 60_000, NOW);
  assert.equal(isQuotaExhausted(unlimitedLimits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), null);
  assert.deepEqual(makeRunner(unlimitedLimits).runner.presence({ agent: 'codex', model: 'gpt-6.2-sol' }), { state: 'online', usingCredits: true });
});

test('Codex window exhausted without usable credits or after server rejection is marked quota_exhausted with reset time', async () => {
  const cases = [
    { name: 'no credits object', bucket: { credits: null } },
    { name: 'hasCredits false', bucket: { credits: { hasCredits: false, unlimited: false, balance: '0' } } },
    { name: 'zero balance', bucket: { credits: { hasCredits: true, unlimited: false, balance: '0.00' } } },
    { name: 'spendControlReached', bucket: { spendControlReached: true } },
    { name: 'workspace owner credits depleted', bucket: { rateLimitReachedType: 'workspace_owner_credits_depleted' } },
    { name: 'workspace member credits depleted', bucket: { rateLimitReachedType: 'workspace_member_credits_depleted' } },
  ];
  for (const item of cases) {
    const account = { ...accountResult(codexPayload({ bucket: item.bucket }), NOW), connection: { kind: 'subscription', observedAt: NOW } };
    const limits = subscriptionLimits(account, 'codex-account', 60_000, NOW);
    assert.equal(limits.usingCredits, undefined, item.name);
    const exhausted = isQuotaExhausted(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW });
    assert.deepEqual(exhausted, { reason: 'quota_exhausted', detail: 'quota_window_exhausted', resetsAt: RESET_MS }, item.name);
    const { runner, calls } = makeRunner(limits);
    assert.deepEqual(runner.presence({ agent: 'codex', model: 'gpt-6.2-sol' }), { state: 'offline', reason: 'quota_exhausted', resetsAt: RESET_MS }, item.name);
    const res = await runner.runMemoryCall({ projectId: 'p1', prompt: 'hi' });
    assert.equal(res.ok, false, item.name);
    assert.equal(calls(), 0, item.name);
  }

  // Explicit server refusal overrides credits.
  const merged = mergeLimits(null, codexPayload(), 'scope-1', NOW);
  assert.equal(merged.state, 'ready');
  assert.equal(merged.usingCredits, true);
  const rejected = restrictedLimits(merged, 'spend_limit', 'scope-1', NOW + 1000);
  assert.equal(rejected.state, 'unavailable');
  assert.equal(isQuotaExhausted(rejected, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW + 1000 })?.reason, 'quota_exhausted');
  assert.equal(isUsingCredits(rejected, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW + 1000 }), false);
});

test('Codex with available included window is online without usingCredits', () => {
  const account = {
    ...accountResult(codexPayload({
      top: { ordinaryUsageAllowed: true },
      bucket: { secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: RESET_SEC }, rateLimitReachedType: null },
    }), NOW),
    connection: { kind: 'subscription', observedAt: NOW },
  };
  const limits = subscriptionLimits(account, 'codex-account', 60_000, NOW);
  assert.equal(limits.usingCredits, undefined);
  assert.equal(isQuotaExhausted(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), null);
  assert.equal(isUsingCredits(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), false);
  assert.deepEqual(makeRunner(limits).runner.presence({ agent: 'codex', model: 'gpt-6.2-sol' }), { state: 'online' });
});

test('credits survive sparse rolling updates, retention, native refresh, dispatch frames and clear quota cooldowns', async t => {
  const initial = mergeLimits(null, codexPayload(), 'scope-1', NOW);
  assert.equal(initial.state, 'ready');
  assert.equal(initial.usingCredits, true);

  // Rolling update omitting credits and reporting null spendControlReached retains prior credits.
  const rolling = { rateLimits: { limitId: 'codex', primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: RESET_SEC }, spendControlReached: null } };
  const sparse = mergeLimits(initial, rolling, 'scope-1', NOW + 1000);
  assert.deepEqual(sparse.credits, initial.credits);
  assert.equal(sparse.spendControlReached, false);
  assert.equal(sparse.state, 'ready');
  assert.equal(sparse.usingCredits, true);

  // Explicit credits: null clears credits and makes the exhausted ordinary window unavailable.
  const cleared = mergeLimits(sparse, { rateLimits: { limitId: 'codex', credits: null } }, 'scope-1', NOW + 2000);
  assert.equal(cleared.credits, null);
  assert.equal(cleared.state, 'unavailable');
  assert.equal(cleared.usingCredits, undefined);

  // retainAccount and retainLimits preserve credits through loading/sparse observations.
  const prevAccount = { ...accountResult(codexPayload(), NOW), connection: { kind: 'subscription', observedAt: NOW, scopeId: 'a' } };
  const heldAccount = retainAccount(prevAccount, { resets: null, resetQuery: { state: 'loading' } });
  assert.deepEqual(heldAccount.credits, prevAccount.credits);
  assert.equal(heldAccount.ordinaryUsageAllowed, false);
  const heldLimits = retainLimits(initial, { ...initial, observedAtMs: NOW + 1000, credits: undefined, spendControlReached: null });
  assert.deepEqual(heldLimits.credits, initial.credits);
  assert.equal(heldLimits.spendControlReached, false);

  // dispatch-account validates and preserves credits, rejecting malformed balances.
  const frame = {
    type: 'dispatch-account', id: randomUUID(), projectId: 'p', sessionKey: 'k',
    connection: { kind: 'subscription', observedAt: Date.now() },
    limits: { ...initial, observedAtMs: Date.now() },
  };
  assert.equal(validDispatch(frame), true);
  assert.deepEqual(dispatchAccount(frame).credits, initial.credits);
  assert.equal(validDispatch({ ...frame, limits: { ...frame.limits, credits: { hasCredits: true, unlimited: false, balance: 'bad' } } }), false);

  // Native runtime refresh forwards credits through CodexAccountUsage.
  const service = new CodexAccountUsage({ scope: async () => null });
  t.after(() => service.dispose());
  const opts = { cwd: process.cwd(), codexHome: process.cwd(), env: process.env, accountLaunch: 'project-open-v1' };
  service.attachRuntime(opts, { readLimits: async () => initial });
  const observed = await new Promise(resolve => {
    const watch = service.watch(opts, value => { if (value.resetQuery.state !== 'loading') { watch.dispose(); resolve(value); } });
  });
  assert.deepEqual(observed.credits, initial.credits);
  assert.equal(observed.ordinaryUsageAllowed, false);

  // Observing credits-backed Codex limits clears any stale quota_exhausted cooldown.
  const clearedFilters = [];
  const observer = createCooldownObserver({ clearCooldown: filter => clearedFilters.push(filter), now: () => NOW });
  observer.observeQuota('codex', initial);
  assert.deepEqual(clearedFilters, [{ agent: 'codex', reason: 'quota_exhausted' }]);
});

test('explicitly configured unavailable lead CLI is never silently replaced by another CLI', () => {
  const installed = { claude: true, codex: false, agy: true };
  const catalog = modelSeats.catalog(installed, []);
  const explicitCodex = modelSeats.leadConfiguration({ orchestrator: { model: 'gpt-6.2-sol', effort: 'low' } }, 'orchestrator', installed, catalog);
  assert.equal(explicitCodex.leadAgent, null);
  const unset = modelSeats.leadConfiguration({}, 'orchestrator', installed, catalog);
  assert.equal(unset.leadAgent, 'claude');
});

test('cross-CLI lead switch replaces an unstarted trust-blocked Claude terminal while live sessions still wait', () => {
  const host = createSwitchHost({ isLocalAgentCommand: () => false });
  const unstarted = {
    identity: {
      agent: 'claude', cliActive: true, status: 'codex', sessionId: 's1',
      needsInput: { message: 'trust folder', since: NOW },
      cliState: { sessionId: 's1', state: 'waiting' },
      completionWork: { reading: true, tasks: new Map(), services: new Set() },
    },
    spec: { agent: 'claude', hasHistory: false },
  };
  const switching = host.observeSwitchTerminal(unstarted, { agent: 'codex', path: 'native' });
  assert.equal(switching.state, 'idle');
  assert.equal(switching.pending, false);
  assert.deepEqual(switching.background, { known: true, count: 0 });

  // Same-provider switch or live session with a providerSessionId keeps pending=true.
  const sameProvider = host.observeSwitchTerminal(unstarted, { agent: 'claude', path: 'api' });
  assert.equal(sameProvider.pending, true);
  const live = { ...unstarted, identity: { ...unstarted.identity, claudeSessionId: randomUUID() } };
  const liveCross = host.observeSwitchTerminal(live, { agent: 'codex', path: 'native' });
  assert.equal(liveCross.pending, true);
  assert.equal(liveCross.state, 'working');
});
