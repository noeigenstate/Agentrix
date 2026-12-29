// A refresh of the model list while a Claude session runs: the catalog hears what Claude Code reports, no more and no less.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
const { createModelProbes } = require('../electron/features/agents/usage-host.cjs');
const { ModelCatalog, trackModelRuntime } = require('../electron/features/routing/model-catalog.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const row = (value, resolvedModel, extra) => ({ value, resolvedModel, displayName: value, description: 'Reported', supportedEffortLevels: ['high'], ...extra });
async function refreshed(t, reports) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-model-refresh-')), fake = fakeSdk(), { query } = fake.sdk;
  t.after(() => fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  let rows;
  fake.sdk.query = spec => Object.assign(query(spec), { supportedModels: async () => rows, getContextUsage: async () => ({}) });
  const session = createClaudeSession({ agent: 'claude', owner: 'gui', runtimeSessionId: randomUUID(), terminalId: 't', projectId: 'p', cwd: directory,
    env: { PATH: '' }, model: 'claude-sonnet-5-6', effort: 'high', fast: false }, () => {}, { loadSdk: async () => fake.sdk, resolveExecutable: async () => 'synthetic-only',
    credentials: { status: () => ({ saved: true }), read: () => 'synthetic-key' }, usage: {} });
  t.after(() => session.close());
  await session.start();
  await session.applyRouting({ model: 'claude-opus-5-5', effort: 'high', fast: false });
  await session.send({ clientMessageId: 'status', text: '/status' });
  const runtimes = new Set(), manifest = { id: 'claude', install: {} }, probed = [];
  let catalog;
  trackModelRuntime(session, { runtimes, observe: seen => catalog.accept('claude', seen) });
  const probes = createModelProbes({ app: { getPath: () => directory }, path, fs, seatModelRuntimes: { claude: runtimes }, agents: { getState: () => ({}) },
    adapters: () => [{ manifest, modelProbe: async () => { probed.push('probe'); return null; } }] });
  catalog = new ModelCatalog({ dataDir: directory, probes });
  for (rows of reports) await catalog.refresh('manual');
  assert.deepEqual(probed, [], 'the live session answers, so no process is started for it');
  return model => catalog.rows().find(entry => entry.model === model);
}

test('a model Claude Code no longer lists is told as gone although a session still runs it', async t => {
  const find = await refreshed(t, [[row('claude-opus-5-5', 'claude-opus-5-5', { supportsFastMode: true })], [row('claude-opus-5-6', 'claude-opus-5-6', { supportsFastMode: true })]]);
  assert.equal(find('claude-opus-5-6').listed, true);
  assert.deepEqual([find('claude-opus-5-5').listed, find('claude-opus-5-5').fast], [false, true]);
});

test('a second row of a model that says nothing of speed leaves the Fast its first row reported', async t => {
  const find = await refreshed(t, [[row('opus', 'claude-opus-5-6', { supportsFastMode: true }), row('claude-opus-5-6', 'claude-opus-5-6')]]);
  assert.deepEqual([find('claude-opus-5-6').fast, find('claude-opus-5-6').alias, find('claude-opus-5-6').efforts], [true, 'opus', ['high']]);
});
