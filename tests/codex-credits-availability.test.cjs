const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { accountResult, CodexAccountUsage } = require('../electron/features/agents/codex-account-usage.cjs');
const { retainAccount, retainLimits } = require('../electron/features/agents/usage-observation.cjs');
const { dispatchAccount, validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { mergeLimits, restrictedLimits } = require('../electron/features/codex-app-server/account.cjs');
const { subscriptionLimits } = require('../electron/features/native-session/usage.cjs');
const { createMemberAvailability, isQuotaExhausted, isUsingCredits } = require('../electron/features/native-session/member-availability.cjs');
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

// The presence of a signed-in Codex member whose quota reads as given.
const presenceWith = quota => createMemberAvailability({
  now: () => NOW, getAccountState: () => ({ loggedIn: true, billingPath: 'subscription' }), getQuotaState: () => quota,
}).presence({ agent: 'codex', model: 'gpt-6.2-sol' });

test('Codex window exhausted with available credits stays available and reports usingCredits', async () => {
  const account = { ...accountResult(codexPayload(), NOW), connection: { kind: 'subscription', observedAt: NOW, scopeId: 'acct-1' } };
  const limits = subscriptionLimits(account, 'codex-account', 60_000, NOW);
  assert.equal(limits.ordinaryUsageAllowed, false);
  assert.deepEqual(limits.credits, { hasCredits: true, unlimited: false, balance: '44859.6458790000' });
  assert.equal(limits.spendControlReached, false);
  assert.equal(limits.usingCredits, true);
  assert.equal(isQuotaExhausted(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), null);
  assert.equal(isUsingCredits(limits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), true);

  assert.deepEqual(presenceWith(limits), { state: 'online', usingCredits: true });

  // Unlimited credits also keep Codex available.
  const unlimitedLimits = subscriptionLimits({
    ...accountResult(codexPayload({ bucket: { credits: { hasCredits: false, unlimited: true, balance: null } } }), NOW),
    connection: account.connection,
  }, 'codex-account', 60_000, NOW);
  assert.equal(isQuotaExhausted(unlimitedLimits, { agent: 'codex', model: 'gpt-6.2-sol', now: NOW }), null);
  assert.deepEqual(presenceWith(unlimitedLimits), { state: 'online', usingCredits: true });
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
    assert.deepEqual(presenceWith(limits), { state: 'offline', reason: 'quota_exhausted', resetsAt: RESET_MS }, item.name);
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
  assert.deepEqual(presenceWith(limits), { state: 'online' });
});

test('credits survive sparse rolling updates, retention, native refresh and dispatch frames', async t => {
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
  // The presence reads the limits as they are now: once credits back the window the member is online again at once.
  assert.deepEqual(presenceWith(cleared), { state: 'offline', reason: 'quota_exhausted', resetsAt: RESET_MS });
  assert.deepEqual(presenceWith(initial), { state: 'online', usingCredits: true });
});

test('explicitly configured unavailable lead CLI is never silently replaced by another CLI', () => {
  const installed = { claude: true, codex: false, agy: true };
  const catalog = modelSeats.catalog(installed, []);
  const explicitCodex = modelSeats.leadConfiguration({ orchestrator: { model: 'gpt-6.2-sol', effort: 'low' } }, 'orchestrator', installed, catalog);
  assert.equal(explicitCodex.leadAgent, null);
  const unset = modelSeats.leadConfiguration({}, 'orchestrator', installed, catalog);
  assert.equal(unset.leadAgent, 'claude');
});

