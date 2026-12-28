const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { buildSeatSnapshot, cleanConfig, compactConfig, expandV1Team, hasConfiguredV1Team, resolveTeam, validateTeam, V1_DEFAULT_SEATS } = require('../electron/features/routing/team-roles.cjs');
const { roleIds } = require('../electron/features/routing/role-defaults.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');

const skill = fs.readFileSync(path.join(__dirname, '../resources/routing/model-routing.md'), 'utf8');
const entry = guideMetadata(skill, 'model-routing');
const installed = { claude: true, codex: true };
const catalog = modelSeats.catalog(installed, [{ model: 'gpt-6.2-sol' }, { model: 'gpt-peer' }]);
const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
const seat = model => ({ model, effort: 'high' });
const config = (roles = {}) => ({ roles });
const copy = (from, name, fields = {}) => ({ from, name, duty: 'Review builds', ...fields });
const resolve = value => resolveTeam(entry, cleanConfig(value, entry, catalog).config, defaults);

test('the default library is disabled and inherits the intended seats', () => {
  const team = resolve(config());
  assert.deepEqual(team.seats, ['orchestrator']);
  assert.deepEqual(team.roles.filter(role => !role.enabled).map(role => role.id), entry.library);
  assert.deepEqual(team.effective, { orchestrator: defaults.orchestrator });
  const changed = resolve(config({
    developer: { enabled: true, ...seat('sonnet') }, reviewer: { enabled: true }, qa: { enabled: true },
    frontend: { enabled: true }, backend: { enabled: true }, security: { enabled: true },
  }));
  assert.deepEqual(changed.effective.frontend, seat('sonnet'));
  assert.deepEqual(changed.effective.backend, seat('sonnet'));
  assert.deepEqual(changed.fresh, ['reviewer', 'qa', 'security']);
});

test('Ultracode is a boolean choice for the Claude orchestrator only', () => {
  const orchestrator = { ...seat('opus'), ultracode: true };
  const raw = config({ orchestrator, designer: { ...seat('sonnet'), ultracode: true }, qa: { ultracode: true } });
  const { config: cleaned } = cleanConfig(raw, entry, catalog, { stored: true, file: true });
  assert.deepEqual(resolveTeam(entry, cleaned, defaults).effective, { orchestrator });
  assert.deepEqual(compactConfig(entry, cleaned), config({ orchestrator, designer: seat('sonnet') }), 'only the lead keeps Ultracode');
  for (const rejected of [{ ...orchestrator, model: 'gpt-6.2-sol' }, { ...orchestrator, ultracode: 'true' }]) {
    assert.throws(() => cleanConfig(config({ orchestrator: rejected }), entry, catalog), { code: 'ultracode-not-allowed' });
  }
  assert.deepEqual(modelSeats.resolveSeat(orchestrator, null, installed, catalog), seat('opus'));
  assert.deepEqual(modelSeats.resolveSeat({ ...orchestrator, model: 'gpt-6.2-sol' }, null, installed, catalog, true), seat('gpt-6.2-sol'));
});

test('legacy copies inherit the source model and use their own resolved permissions, and a reviewer copy always checks', () => {
  const roles = { developer: { enabled: true }, reviewer: { enabled: false }, 'x-review': copy('reviewer', 'Review Lead', { fresh: false, ...seat('gpt-peer') }),
    frontend: { enabled: true }, 'x-app': copy('frontend', 'Application'), qa: { enabled: false } };
  const value = config(roles), team = resolve(value);
  assert.ok(team.seats.indexOf('x-app') === team.seats.indexOf('frontend') + 1);
  assert.deepEqual(team.reviewers, ['x-review']);
  assert.deepEqual(team.fresh, ['x-review'], 'a stored false does not take a checker away');
  assert.deepEqual(team.authors, ['developer', 'frontend', 'x-app']);
  assert.equal(validateTeam(team), null);
  assert.equal(validateTeam(resolve(config({ reviewer: { enabled: false } }))), null, 'a team without a reviewer is the conductor\'s choice');
});

test('who checks is no setting: a stored false is ignored and dropped, a stored true on another role still counts', () => {
  const stored = config({ qa: { enabled: true, fresh: false }, 'x-qa-1': copy('qa', 'QA Two', { fresh: false }), security: { fresh: false },
    designer: { enabled: true, fresh: true }, 'x-look': copy('designer', 'Look Two', { fresh: false }), architect: { enabled: true, fresh: false } });
  const { config: clean, ignored } = cleanConfig(stored, entry, catalog, { stored: true, file: true }), team = resolveTeam(entry, clean, defaults);
  assert.deepEqual([ignored, [...team.fresh].sort()], [[], ['designer', 'qa', 'security', 'x-look', 'x-qa-1']]);
  const map = buildSeatSnapshot(team.effective, catalog, team.roles);
  assert.deepEqual(['qa', 'x-qa-1', 'architect'].map(id => map[id].fresh), [true, true, false]);
  const { roles } = compactConfig(entry, clean);
  assert.deepEqual(Object.keys(roles).filter(id => Object.hasOwn(roles[id], 'fresh')), ['designer']);
  assert.deepEqual(cleanConfig({ roles }, entry, catalog, { stored: true, file: true }).config.roles.designer.fresh, true);
  assert.throws(() => cleanConfig(config({ qa: { fresh: 'no' } }), entry, catalog), { code: 'invalid-role' });
});

test('copies follow their number in a project nobody saved again, and a saved order stays', () => {
  const ids = Array.from({ length: 12 }, (_, index) => `x-qa-${index + 1}`), roles = { qa: { enabled: true }, ...Object.fromEntries([...ids].sort().map(id => [id, copy('qa', id)])) };
  const team = resolve(config(roles)), order = ['x-qa-10', 'x-qa-2', 'qa', ...ids.filter(id => !['x-qa-10', 'x-qa-2'].includes(id))];
  assert.deepEqual(team.seats, ['orchestrator', 'qa', ...ids]);
  assert.equal(team.order, undefined);
  assert.deepEqual(resolve({ roles, order }).seats, ['orchestrator', ...order]);
  assert.deepEqual(compactConfig(entry, cleanConfig({ roles, order }, entry, catalog).config).order, order);
});

test('stored partial seats are ignored and a saved choice stays when it equals the default', () => {
  const raw = config({ future: seat('opus'), qa: { enabled: true }, frontend: { enabled: true, effort: 'medium' }, 'game-qa': { enabled: true, ...seat('sonnet') } }, { memory: 'follow' });
  const { config: clean, ignored } = cleanConfig(raw, entry, catalog, { stored: true });
  assert.deepEqual(ignored, ['roles.future', 'roles.frontend.seat']);
  const team = resolveTeam(entry, clean, defaults);
  assert.deepEqual(compactConfig(entry, clean), config({ frontend: { enabled: true }, qa: { enabled: true }, 'game-qa': { enabled: true, ...seat('sonnet') } }));
  assert.ok(['qa', 'game-qa'].every(id => team.roles.some(role => role.id === id && role.enabled)));
  assert.throws(() => cleanConfig(config({ reviewer: { name: 'Review' } }), entry, catalog), { code: 'invalid-role' });
  const manyCustom = Object.fromEntries(Array.from({ length: 30 }, (_, index) => ['x-extra-' + index, copy('developer', 'Role ' + index, { enabled: true })]));
  const manyOrder = Array.from({ length: 70 }, (_, index) => index < 30 ? 'x-extra-' + index : 'x-order-' + index);
  assert.equal(validateTeam(resolve({ roles: manyCustom, order: manyOrder })), null);
});

test('a role whose text the project replaced still carries its shipped text', () => {
  const own = resolveTeam(entry, config({}), {}).roles.find(role => role.id === 'qa');
  assert.equal(own.shipped, undefined);
  const changed = resolveTeam(entry, config({ qa: { definition: { ...own.definition, description: '只属于这个项目' } } }), {}).roles.find(role => role.id === 'qa');
  assert.equal(changed.definition.description, '只属于这个项目');
  assert.deepEqual(changed.shipped, { definition: own.definition, definitionEnglish: own.definitionEnglish });
});

test('Codex-only library seats expose their seed and portable files retain the explicit override', () => {
  const codex = { codex: true }, defaults = modelSeats.defaultsFor(codex, modelSeats.catalog(codex), roleIds(entry));
  const value = config({ 'game-designer': { enabled: true, ...defaults.orchestrator } });
  const team = resolveTeam(entry, value, defaults);
  const designer = team.roles.find(role => role.id === 'game-designer'), frontend = team.roles.find(role => role.id === 'frontend');
  assert.deepEqual(designer.defaultSeat, defaults.orchestrator);
  assert.equal(designer.defaultEnabled, false);
  assert.equal(designer.defaultFresh, false);
  assert.equal(frontend.inherits, 'developer');
  assert.deepEqual(compactConfig(entry, value).roles['game-designer'], value.roles['game-designer']);
});

test('v1 team expansion preserves configured teams and keeps unconfigured configs orchestrator-only', () => {
  assert.deepEqual(V1_DEFAULT_SEATS, ['product', 'architect', 'designer', 'developer', 'reviewer', 'qa']);
  for (const unconfigured of [null, {}, config(), config({ orchestrator: seat('sonnet') }), { conductor: false, roles: {} }]) {
    assert.equal(hasConfiguredV1Team(unconfigured), false);
    assert.deepEqual(expandV1Team(unconfigured), unconfigured);
  }
  const conductorOnly = { conductor: true, roles: {} };
  assert.equal(hasConfiguredV1Team(conductorOnly), true);
  assert.deepEqual(resolveTeam(entry, expandV1Team(conductorOnly), defaults).seats, ['orchestrator', ...V1_DEFAULT_SEATS]);

  const ordered = { roles: {}, order: ['developer', 'architect'] };
  assert.equal(hasConfiguredV1Team(ordered), true);
  assert.deepEqual(resolveTeam(entry, expandV1Team(ordered), defaults).seats.slice(0, 3), ['orchestrator', 'developer', 'architect']);

  const partial = config({ architect: seat('haiku'), qa: { enabled: false }, frontend: { enabled: true } });
  assert.equal(hasConfiguredV1Team(partial), true);
  const expanded = expandV1Team(partial);
  assert.deepEqual(expanded.roles.architect, { ...seat('haiku'), enabled: true });
  assert.deepEqual(expanded.roles.qa, { enabled: false });
  assert.deepEqual(expanded.roles.frontend, { enabled: true });
  assert.deepEqual(resolveTeam(entry, expanded, defaults).seats, ['orchestrator', 'product', 'architect', 'designer', 'developer', 'frontend', 'reviewer']);
});
