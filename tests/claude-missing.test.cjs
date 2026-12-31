const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocator } = require('../electron/features/claude-runtime/locator.cjs');
const { createInstall, modelProbe } = require('../electron/features/claude-runtime/adapter.cjs');
const { resolveClaudeExecutable } = require('../electron/features/claude-sdk/executable.cjs');
const { probeClaude } = require('../electron/features/routing/model-probe.cjs');

// npm's Claude Code without its native program, the one install that reads as installed while nothing can run. `ran` holds what was
// started; no Claude Code is: the version check and the SDK are stand-ins.
function fixture(t, { native = false, key = null } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-missing-')), bin = path.join(home, 'npm');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, native ? Buffer.alloc(8192) : 'placeholder', { mode: 0o755 });
  const ran = [], options = { env: { PATH: '' }, platform: 'win32', arch: 'x64', home };
  const locator = createLocator({ storedPath: async () => [bin], probe: (program, _args, _options, done) => {
    queueMicrotask(() => done(null, '99.0.0 (Claude Code)'));
    return { exitCode: null, signalCode: null, kill() {}, program };
  } });
  // As the pinned SDK does: without a path it starts the program of its own package.
  const sdk = { query: ({ options: { pathToClaudeCodeExecutable } }) => {
    ran.push(pathToClaudeCodeExecutable || 'the SDK package’s own claude.exe');
    return { supportedModels: async () => [{ value: 'sonnet' }], interrupt: async () => {}, close() {} };
  } };
  const claudeLocator = { locate: () => locator.locate(options), refresh: () => locator.refresh(options) };
  const host = { app: { isPackaged: false }, probeClaude, createSdkLoader: () => async () => sdk, resolveClaudeExecutable, claudeLocator,
    claudeRuntime: { credentials: { read: () => key } }, apiEnvironment: env => env, process: { env: {} },
    listModels: async () => ({ models: ['claude-listed'] }), netRequest: () => () => {}, electronNet: null };
  return { home, file, ran, host, claudeLocator };
}

const skip = process.platform !== 'win32' && 'Windows install folders';

test('the model list starts no Claude Code when none can run, and the state says the install is incomplete', { skip }, async t => {
  for (const key of [null, 'synthetic']) {
    const { home, ran, host, claudeLocator } = fixture(t, { key });
    const state = createInstall().stateOf(await claudeLocator.refresh());
    assert.deepEqual(state, { installed: true, incomplete: true }, 'the words shown today for it');
    assert.deepEqual(await modelProbe(host, home, () => state.installed), key ? [{ model: 'claude-listed' }] : []);
    assert.deepEqual(ran, []);
  }
});

test('an install of the owner’s own off the inherited PATH is still found through the stored one and used', { skip }, async t => {
  const { home, file, ran, host, claudeLocator } = fixture(t, { native: true });
  await claudeLocator.refresh();
  assert.deepEqual(await modelProbe(host, home, () => true), [{ value: 'sonnet' }]);
  assert.deepEqual(ran.map(program => fs.realpathSync.native(program)), [fs.realpathSync.native(file)]);
});
