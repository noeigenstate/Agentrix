const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModelCatalog } = require('../electron/features/routing/model-catalog.cjs');
const { catalog, seatIssues } = require('../electron/features/routing/model-seats.cjs');
const { buildSeatSnapshot } = require('../electron/features/routing/team-roles.cjs');

const opus = (resolvedModel, supportedEffortLevels, supportsFastMode) =>
  ({ value: 'opus', resolvedModel, displayName: 'Opus', supportedEffortLevels, supportsFastMode });

test('an alias takes the depths and speed of the release it runs now, not of one its CLI no longer lists', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-hunt-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const models = new ModelCatalog({ dataDir });
  models.accept('claude', [opus('claude-opus-5-5', ['low', 'high'], false)]);
  models.accept('claude', [opus('claude-opus-5-6', ['low', 'high', 'xhigh'], true)]);
  const rows = catalog({ claude: true }, models.rows());
  assert.equal(rows.find(row => row.model === 'claude-opus-5-5').listed, false, 'the earlier release is kept, unlisted');

  const alias = rows.find(row => row.model === 'opus');
  assert.deepEqual(alias.efforts, ['low', 'high', 'xhigh']);
  assert.equal(alias.fast, true);

  const seats = { developer: { model: 'opus', effort: 'xhigh', fast: true } };
  const issues = seatIssues(seats, rows, false, { installed: { claude: true } });
  assert.deepEqual(issues, []);
  const { developer } = buildSeatSnapshot(seats, rows, [], { issues });
  assert.deepEqual([developer.effort, developer.unavailable], ['xhigh', undefined], 'the role starts at the chosen depth');
});
