const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { ModelCatalog } = require('../electron/features/routing/model-catalog.cjs');
const { catalog, concreteAlias, seatIssues } = require('../electron/features/routing/model-seats.cjs');
const { buildSeatSnapshot } = require('../electron/features/routing/team-roles.cjs');
const { createMemberAvailability } = require('../electron/features/native-session/member-availability.cjs');

const GUIDE_FILE = path.join(__dirname, '../resources/routing/model-routing.md');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-models-main-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

test('a model listed twice keeps the depths and the alias its list named, whichever row comes first', t => {
  const model = 'claude-opus-5-5';
  const alias = { value: 'opus', resolvedModel: model, displayName: 'Opus' }, plain = { value: model, displayName: 'Opus 5.5' };
  const depths = { supportedEffortLevels: ['low', 'high'] };
  const lists = [[{ ...alias, ...depths }, plain], [plain, { ...alias, ...depths }], [alias, { ...plain, ...depths }], [{ ...plain, ...depths }, alias]];
  for (const [index, list] of lists.entries()) {
    const models = new ModelCatalog({ dataDir: tempDir(t) });
    models.accept('claude', list);
    const rows = catalog({ claude: true }, [...models.rows(), { model: 'claude-opus-9', label: 'Opus 9' }]);
    for (const id of [model, 'opus']) assert.deepEqual(rows.find(row => row.model === id).efforts, ['low', 'high'], `${index}: ${id}`);
    assert.equal(concreteAlias('opus', rows), model, `${index}: the alias runs the release its CLI names`);
    assert.equal(seatIssues({ qa: { model, effort: 'max' } }, rows)[0]?.code, 'effort-unsupported', `${index}`);
  }
});

test('a model whose list says it has no depths no longer offers the ones guessed before; depths once read stay', t => {
  const models = new ModelCatalog({ dataDir: tempDir(t) }), model = 'gemini-4-neon';
  const efforts = () => models.rows().find(row => row.model === model).efforts;
  models.accept('agy', [{ model, label: 'Neon', fast: false }]);
  assert.ok(efforts().includes('xhigh'), 'no list was read yet, so every depth of the CLI is offered');
  models.accept('agy', [{ model, label: 'Neon', efforts: ['default'], fast: false }]);
  assert.deepEqual(efforts(), ['default']);
  models.accept('agy', [{ model, label: 'Neon', efforts: ['low', 'high'], fast: false }]);
  models.accept('agy', [{ model, label: 'Neon', efforts: ['default'], fast: false }]);
  assert.deepEqual(efforts(), ['low', 'high']);
});

test('an accepted team file that names no depth keeps the accepted depth when the model list changes, also after a restart', t => {
  const root = tempDir(t), dir = path.join(root, 'app'), model = 'gemini-4-neon';
  fs.mkdirSync(path.join(dir, '.agentrix'), { recursive: true });
  const file = path.join(dir, '.agentrix', 'routing.json');
  const write = roles => fs.writeFileSync(file, JSON.stringify({ format: 'agentrix-routing', version: 2, roles }));
  write({ developer: { enabled: true, model } });
  let defaultEffort = 'high';
  const open = () => {
    const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: GUIDE_FILE, getProjects: () => [{ id: 'p', path: dir }],
      getAgents: () => ({ claude: { installed: true }, agy: { installed: true } }),
      getModels: () => [{ model, label: 'Neon', efforts: ['low', 'medium', 'high'], defaultEffort }] });
    t.after(() => store.close());
    return store;
  };
  const read = store => { const { routing, effective } = store.seatsInfo('p', null, true); return [routing.state, effective.developer?.effort]; };
  const first = open();
  assert.equal(first.resolveRouting('p', 'apply', first.seatsInfo('p').routing.digest).ok, true);
  assert.deepEqual(read(first), ['trusted', 'high']);
  defaultEffort = 'medium';
  assert.deepEqual(read(first), ['trusted', 'high']);
  first.close();
  const restarted = open();
  assert.deepEqual(read(restarted), ['trusted', 'high']);
  write({ developer: { enabled: true, model, effort: 'low' } });
  assert.deepEqual(read(restarted), ['pending', 'high'], 'a file that did change still waits for the owner');
});

test('a speed the CLI does not have is told even when nothing is known of the model’s speed', () => {
  const rows = catalog({ claude: true, codex: true }, [{ model: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['high'] }]);
  const map = { qa: { model: 'claude-opus-5-5', effort: 'high', fast: 'ultrafast' }, developer: { model: 'gpt-9-new', effort: 'high', fast: 'ultrafast' } };
  assert.equal(buildSeatSnapshot(map, rows, []).qa.fast, false);
  assert.deepEqual(seatIssues(map, rows).filter(issue => issue.code === 'fast-unsupported'), [{ slot: 'qa', code: 'fast-unsupported', substitute: false }]);
});

test('presence judges the chosen model by its own list entry, install and quota', () => {
  const now = 1_700_000_000_000, used = { primary: { usedPercent: 100, resetsAtMs: now + 5000 } }, free = { primary: { usedPercent: 10 } };
  let install = null, models = null, limitsById = {};
  const availability = createMemberAvailability({ now: () => now, getInstallState: () => install, getAccountState: () => null,
    getModelCatalog: () => models && { refreshedAt: now, models }, getQuotaState: () => ({ limitsById }) });
  const reason = (agent, model) => availability.presence({ agent, model }).reason ?? null;

  models = [{ model: 'claude-sonnet-5-5', alias: 'sonnet' }];
  assert.equal(reason('claude', 'opus'), null, 'the window offers an alias whatever the list names');
  assert.equal(reason('claude', 'claude-opus-4-1'), 'model_unavailable');
  models = null;

  install = { installed: true, incomplete: true };
  assert.equal(reason('claude', 'opus'), 'not_installed');
  install = null;

  limitsById = { five_hour: free, seven_day_sonnet: used };
  assert.deepEqual(['opus', 'claude-opus-5-5', 'sonnet', 'claude-sonnet-5-5[1m]'].map(model => reason('claude', model)),
    [null, null, 'quota_exhausted', 'quota_exhausted']);
  limitsById = { seven_day: used };
  assert.equal(reason('claude', 'opus'), 'quota_exhausted');
  limitsById = { codex: free, codex_other: used };
  assert.equal(reason('codex', 'gpt-6.1-sol'), null);
  limitsById = { gemini: used };
  assert.deepEqual([reason('agy', 'gemini-4-neon'), reason('agy', 'agy:claude-opus-5-5')], ['quota_exhausted', null]);
  limitsById = { 'gemini-1': used };
  assert.equal(reason('agy', 'gemini-4-neon'), 'quota_exhausted');
});
