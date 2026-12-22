const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createResolver } = require('../electron/features/claude-runtime/resolver.cjs');
const { createStateReaders, watchAvailability } = require('../electron/features/native-session/service-availability.cjs');
const { createMemberAvailability } = require('../electron/features/native-session/member-availability.cjs');

function claudeRuntimeFixture() {
  let saved = true, version = 0;
  const resolver = createResolver({
    keySaved: () => saved,
    keyVersion: () => version,
    inspectCli: async () => ({ status: 'ok', version: '2.1.318' }),
  });
  const runtime = {
    resolver,
    credentials: {
      status: () => ({ saved }),
      save(key) { saved = !!key; version++; resolver.reset(); return { saved }; },
    },
    facts: resolver.facts,
    route: () => ({ billing: resolver.route(), refusal: resolver.keyRefusal(), choice: null }),
    onAvailabilityChange: resolver.subscribe,
    setSaved(value) { saved = value; },
  };
  return runtime;
}

test('API path surfaces invalid_key, key_forbidden, credits_exhausted and account_limit through real Reason facts and notifies watchers', () => {
  const runtime = claudeRuntimeFixture();
  let notifications = 0;
  const availability = createMemberAvailability({
    getClaudeRuntime: () => runtime,
    onAvailabilityChange: () => { notifications++; },
  });
  availability.observeClaudeRuntime(runtime);
  const check = () => availability.presence({ projectId: 'p', agent: 'claude', model: 'claude-opus-4-6', billingPath: 'api' });

  assert.deepEqual(check(), { state: 'online' });
  const before = notifications;

  // 1. invalid_key from a session on the API key
  runtime.resolver.observe({ kind: 'failure', scope: 'p', code: 'invalid_key', observed: runtime.resolver.generation(), via: 'api' });
  assert.deepEqual(check(), { state: 'offline', reason: 'not_logged_in' });
  assert.equal(notifications, before + 1, 'invalid_key notifies availability watchers');

  // Recovery via connection test ok
  runtime.resolver.observe({ kind: 'key', status: 'ok', observed: runtime.resolver.generation() });
  assert.deepEqual(check(), { state: 'online' });
  assert.equal(notifications, before + 2);

  // 2. key_forbidden from connection test
  runtime.resolver.observe({ kind: 'key', status: 'forbidden', observed: runtime.resolver.generation() });
  assert.deepEqual(check(), { state: 'offline', reason: 'not_logged_in' });
  assert.equal(notifications, before + 3);
  runtime.resolver.observe({ kind: 'key', status: 'ok', observed: runtime.resolver.generation() });
  assert.equal(notifications, before + 4);

  // 3. credits_exhausted on the saved API key
  runtime.resolver.observe({ kind: 'failure', scope: 'p', code: 'credits_exhausted', observed: runtime.resolver.generation(), via: 'api' });
  assert.deepEqual(check(), { state: 'offline', reason: 'quota_exhausted' });
  assert.equal(notifications, before + 5, 'credits_exhausted notifies availability watchers');

  // Accepted turn on the key clears limit
  runtime.resolver.observe({ kind: 'success', scope: 'p', observed: runtime.resolver.generation(), via: 'api' });
  assert.deepEqual(check(), { state: 'online' });
  assert.equal(notifications, before + 6);

  // 4. account_limit on the saved API key
  runtime.resolver.observe({ kind: 'failure', scope: 'p', code: 'account_limit', observed: runtime.resolver.generation(), via: 'api' });
  assert.deepEqual(check(), { state: 'offline', reason: 'quota_exhausted' });
  assert.equal(notifications, before + 7);
});

test('createStateReaders distinguishes API key limits from sign-in limits and handles Reason objects', () => {
  const runtime = claudeRuntimeFixture();
  const readers = createStateReaders({ getClaudeRuntime: () => runtime });

  // A limit observed on the sign-in (subscription) must not mark the API key path exhausted.
  runtime.resolver.observe({ kind: 'failure', scope: 'p', code: 'credits_exhausted', observed: runtime.resolver.generation(), via: 'subscription' });
  assert.equal(readers.getQuotaState('claude', { projectId: 'p', billingPath: 'api' }), null);
  assert.deepEqual(readers.getAccountState('claude', { projectId: 'p', billingPath: 'api' }), { hasApiKey: true, billingPath: 'api' });

  // A limit observed on the API key is returned with string reason name (not a Reason object).
  runtime.resolver.observe({ kind: 'failure', scope: 'p', code: 'account_limit', observed: runtime.resolver.generation(), via: 'api' });
  assert.deepEqual(readers.getQuotaState('claude', { projectId: 'p', billingPath: 'api' }), {
    exhausted: true, reason: 'account_limit', resetsAtMs: null,
  });

  // watchAvailability notifies when keyRefusal transitions even through route() fallback stubs.
  let changes = 0, notify;
  let refusal = null;
  const watcher = watchAvailability(() => { changes++; });
  watcher.observeClaudeRuntime({
    credentials: { status: () => ({ saved: true }) },
    facts: () => [],
    route: () => ({ billing: refusal ? 'subscription' : 'api', refusal }),
    onAvailabilityChange(fn) { notify = fn; return () => {}; },
  });
  assert.equal(changes, 1);
  refusal = { name: 'key', reason: { code: 'claude.key_forbidden' } };
  notify();
  assert.equal(changes, 2);
});
