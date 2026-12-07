const { test } = require('node:test');
const assert = require('node:assert/strict');
const { nextPath } = require('../electron/features/native-session/usage.cjs');

// Local Codex always uses app-server, whatever Claude's key, budget or limits say.
test('Codex stays on app-server whatever Claude\'s key, budget or limits say', () => {
  const claudeFacts = [[], [{ name: 'key', reason: { code: 'claude.no_key' } }], [{ name: 'credits', reason: { code: 'claude.credits_exhausted' } }],
    [{ name: 'billing', reason: { code: 'claude.billing_identity_mismatch' } }]];
  for (const facts of claudeFacts) assert.deepEqual(nextPath('codex', facts, { status: 'ok' }), { path: 'native', reason: null });
});

test('a missing Codex executable is named, never routed to a terminal', () => {
  assert.deepEqual(nextPath('codex', [], { status: 'missing' }), { path: null, reason: 'cli_missing' });
});
