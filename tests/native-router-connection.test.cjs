const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { accountConnection } = require('../electron/features/codex-app-server/account.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');

// Claude runs only through the Agent SDK: a CLI check that fails leaves no path, never a terminal, and a refused key leaves
// Claude Code's own sign-in.
for (const [status, cli, expected] of [
  ['invalid', 'ok', 'subscription'], ['ok', 'missing', null], ['ok', 'too_old', null], ['ok', 'ok', 'api'],
]) test(`connection routing follows key ${status}, CLI ${cli}`, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-conn-route-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let tests = 0, codex; const handlers = new Map();
  const native = createNativeSessions({ directory, claude: { testConnection: async () => { tests++; return { checkedAt: 1, key: { status, detail: null, latencyMs: 1 }, models: null, cli: { status: cli, version: null, required: '2.1.317' }, billing: { status: 'ok', source: 'ANTHROPIC_API_KEY' } }; },
    facts: () => [], route: () => ({ billing: status === 'invalid' ? 'subscription' : 'api', refusal: null }), usage: { summary: () => ({}) } },
    connections: async () => ({ claude: { kind: 'api', source: 'init', observedAt: 1 }, ...(codex ? { codex } : {}) }) });
  native.register((name, handler) => handlers.set(name, handler)); assert.equal(tests, 0);
  assert.throws(() => handlers.get('native:test-connection')({ key: 'renderer-injection' }));
  const result = await handlers.get('native:test-connection')(); assert.equal(result.path, expected); assert.equal(tests, 1);
  if (status === 'invalid') assert.equal(result.reason, 'invalid_key', 'the test says why the key is not the route');
  // 未知 and 未连接 are told apart by evidence: what main said nothing of, or only a placeholder for, is 未知; an absence it observed is 未连接.
  const usage = await native.usage(); assert.equal(usage.agents.claude.connection.kind, 'api');
  assert.equal(usage.agents.codex.connection.kind, 'unknown', 'main said nothing of Codex: not known, and never signed in');
  codex = { kind: 'none', active: false, source: null, observedAt: null };
  assert.equal((await native.usage()).agents.codex.connection.kind, 'unknown', 'an undated none is a placeholder, not an observation');
  codex = { ...codex, observedAt: 2 };
  assert.equal((await native.usage()).agents.codex.connection.kind, 'none', 'an observed absence of any login reads 未连接');
  codex = { ...codex, observedAt: null };
  assert.equal((await native.usage()).agents.codex.connection.kind, 'none', 'and a later placeholder does not turn it back to 未知');
});

for (const billingStatus of ['ok', 'mismatch', 'unknown']) {
  test(`connection routing follows billing ${billingStatus} even with a valid key and CLI`, async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-conn-billing-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const billing = { status: billingStatus, source: billingStatus === 'unknown' ? null : billingStatus === 'ok' ? 'ANTHROPIC_API_KEY' : 'apiKeyHelper' };
    const reason = billingStatus === 'mismatch' ? 'Claude API 计费身份不符（apiKeySource=apiKeyHelper）。' : billingStatus === 'unknown' ? '无法确认 Claude Code 的计费来源。' : null;
    let passedConfig;
    const native = createNativeSessions({ directory, claude: { testConnection: async config => {
      passedConfig = config; return { checkedAt: 1, key: { status: 'ok', detail: null, latencyMs: 1 }, models: ['synthetic'],
        cli: { status: 'ok', version: '2.1.318', required: '2.1.317' }, billing, reason };
    }, facts: () => [], route: () => ({ billing: 'api', refusal: null }) } });
    const result = await native.testConnection();
    assert.equal(result.path, billingStatus === 'ok' ? 'api' : null);
    assert.deepEqual(result.billing, billing); assert.equal(Object.hasOwn(passedConfig, 'monthlyBudgetUsd'), false);
    assert.equal(result.reason, reason);
  });
}
test('account/read sanitizes API and ChatGPT modes without retaining personal fields', () => {
  for (const [type, kind] of [['apiKey', 'api'], ['chatgpt', 'subscription'], ['unexpected', 'unknown']]) {
    const value = accountConnection({ account: { type, email: 'private-fixture', token: 'private-fixture' } }, 123);
    assert.equal(value.kind, kind); assert.ok(!JSON.stringify(value).includes('private-fixture'));
  }
});
