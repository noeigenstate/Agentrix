const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { adapterOf, createAdapter, support } = require('../electron/features/cli-adapters/registry.cjs');
const { CAPABILITY_KEYS, UNSUPPORTED } = require('../electron/features/cli-adapters/capabilities.mjs');
const { terminalLine } = require('../electron/features/cli-adapters/terminal.cjs');
const { translate } = require('../electron/i18n.cjs');
const { readEnvelope, readKeyValue } = require('../electron/features/agents/dispatch-events.cjs');

const fixture = path.join(__dirname, 'fixtures/terminal-example.cjs');
const command = 'terminal-example';
const manifest = {
  id: command, command, label: 'Terminal Example',
  install: { versionPattern: /\d+\.\d+\.\d+/, minVersion: '1.2.0' },
  words: { utilities: ['--version'] },
  supports: Object.fromEntries(CAPABILITY_KEYS.map(key => [key, key === 'terminal' ? { via: 'arg' } : { unsupported: UNSUPPORTED[key] }])),
};
const terminal = { launch: () => ({ argv: ['--interactive'], env: [] }) };
const testAdapter = createAdapter(manifest, { terminal });

test('every unavailable capability of a terminal-only adapter has an English reason', () => {
  assert.deepEqual(support(testAdapter.manifest, 'terminal'), { ok: true, via: 'arg' });
  for (const key of CAPABILITY_KEYS.filter(key => key !== 'terminal')) {
    const outcome = support(testAdapter.manifest, key);
    assert.deepEqual(outcome, { ok: false, reason: UNSUPPORTED[key] });
    assert.match(translate('en', outcome.reason), /^This CLI /, key);
  }
});
