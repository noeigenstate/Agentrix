const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cleanSeat, cleanStoredSeats, catalog, defaultsFor, effective, leadOptions, leadConfiguration } = require('../electron/features/routing/model-seats.cjs');
const fixture = require('./fixtures/team-seats.json');
const ids = fixture.seats;
const both = { claude: true, codex: true };
const seat = (model, effort = 'high', fast) => ({ model, effort, ...(fast === undefined ? {} : { fast }) });
const rejected = (pick, code) => assert.throws(() => cleanSeat(pick), error => error.code === code);

test('seat validation rejects unsafe and oversized model ids and keeps dispatch model syntax', () => {
  for (const model of ['', 'bad model', '-option', 'model;echo', 'model\n', 'a'.repeat(161)]) rejected(seat(model), 'invalid-model');
  for (const model of ['gpt-6.1-sol', 'provider/model:v1@[q]+test', 'a'.repeat(160)]) assert.equal(cleanSeat(seat(model)).model, model);
});

test('effort and fast follow capabilities and orchestrator takes each native provider', () => {
  for (const [model, depth] of [['gpt-6.1-sol', 'max'], ['gemini-4-neon', 'minimal'], ['sonnet', 'ultra']]) {
    assert.equal(cleanSeat(seat(model, depth)).effort, depth, 'no list has ruled the depth out');
    assert.throws(() => cleanSeat(seat(model, depth), 'developer', [{ model, efforts: ['high'] }]), { code: 'invalid-effort' });
    assert.equal(cleanSeat(seat(model, depth), 'developer', [{ model, efforts: ['high'], listed: false }]).effort, depth, 'the list lacks the model');
  }
  rejected(seat('gpt-6.1-sol', 'very high'), 'invalid-effort');
  assert.throws(() => cleanSeat(seat('claude-sonnet-5-5', 'high', true), 'designer',
    [{ model: 'claude-sonnet-5-5', efforts: ['high'], fast: false }]), error => error.code === 'fast-not-allowed');
  assert.equal(cleanSeat(seat('claude-next', 'high', true)).fast, true, 'the speed of a model no list names is unknown, not refused');
  rejected(seat('gpt-next', 'high', 'true'), 'fast-not-allowed');
  for (const model of ['gpt-6.1-sol', 'opus', 'gemini-3.8-flash']) assert.deepEqual(cleanSeat(seat(model), 'orchestrator'), seat(model));
  assert.equal(cleanSeat(seat('opus', 'max')).effort, 'max');
  assert.throws(() => cleanSeat(seat('gpt-next', 'xhigh', true), 'developer', [{ model: 'gpt-next', efforts: ['xhigh'], fast: false }]), { code: 'fast-not-allowed' });
  assert.equal(cleanSeat(seat('gpt-next', 'xhigh', true), 'developer', [{ model: 'gpt-next', efforts: ['xhigh'], fast: true }]).fast, true);
  assert.equal(cleanSeat(seat('gpt-next', 'xhigh', true), 'developer', null, true).fast, true);
});

test('ultrafast is kept or refused, never lowered: a stored choice stays as chosen', () => {
  const rows = [
    { model: 'gpt-6.2-sol', fast: true, ultrafast: true },
    { model: 'gpt-6.1-sol', fast: true },
    { model: 'gpt-next', fast: false },
    { model: 'opus', fast: true, ultrafast: true },
    { model: 'gemini-3.8-flash', fast: false, ultrafast: true },
  ].map(row => ({ ...row, efforts: ['high'] }));
  for (const [index, { model }] of rows.entries()) {
    const choice = seat(model, 'high', 'ultrafast');
    assert.equal(cleanSeat(choice, 'developer', undefined, true).fast, 'ultrafast', model);
    if (index === 0) assert.equal(cleanSeat(choice, 'developer', rows).fast, 'ultrafast');
    else assert.throws(() => cleanSeat(choice, 'developer', rows), { code: 'fast-not-allowed' }, model);
  }
  assert.deepEqual(cleanSeat(seat('opus', 'high', true), 'developer', catalog(both)), seat('opus', 'high', true), 'no list has named its speed yet');
});

test('normalization drops unknown seats and fields without mutating its input', () => {
  const raw = { invented: seat('opus'), developer: { ...seat('gpt-6.1-sol'), private: 'discard' }, orchestrator: seat('opus') };
  const copy = structuredClone(raw), cleaned = cleanStoredSeats(raw, ids);
  assert.deepEqual(cleaned, { developer: seat('gpt-6.1-sol'), orchestrator: seat('opus') });
  assert.deepEqual(raw, copy);
});

test('defaults and catalog describe installed-agent substitutions and provider efforts without enumerating models', () => {
  const models = catalog({ claude: false, codex: true }, [{ value: 'gpt-next', displayName: 'Next', efforts: ['low', 'max', 'high'] }, { value: 'fable-secret' }]);
  assert.equal(models.find(row => row.model === 'opus').available, false);
  assert.match(models.find(row => row.model === 'opus').reason, /not installed/);
  assert.deepEqual(models.find(row => row.model === 'gpt-next').efforts, ['low', 'max', 'high']);
  assert.equal(models.find(row => row.model === 'gpt-next').rank, 3);
  assert.equal(models.some(row => /fable/.test(row.model)), true);
});

test('team defaults follow the newest Sol and substitute on either single-agent install', () => {
  assert.deepEqual(defaultsFor(both, fixture.catalog), fixture.defaults);
  assert.deepEqual(defaultsFor({ claude: true }, fixture.catalog), { ...fixture.defaults, developer: seat('opus') });
  assert.deepEqual(defaultsFor({ codex: true }, fixture.catalog), Object.fromEntries(ids.map(id => [id, seat('gpt-6.2-sol', 'high', true)])));
  assert.deepEqual(defaultsFor({}), {});
});

test('Antigravity leads with its probed catalog and keeps the existing default when Codex is also installed', () => {
  const agy = { agy: true }, flash = seat('gemini-3.8-flash', 'low');
  assert.deepEqual(defaultsFor(agy), {});
  assert.equal(catalog({ codex: true }).some(row => row.family === 'agy'), false);
  const models = catalog(agy, [{ model: 'agy:retired', listed: false }, { model: flash.model, efforts: ['low', 'high'], defaultEffort: 'low' }]);
  assert.deepEqual(defaultsFor(agy, models, ['lead', 'developer']), { lead: flash, developer: flash });
  assert.equal(defaultsFor({ ...agy, codex: true }, models).orchestrator.model, 'gpt-6.1-sol');
  assert.deepEqual(leadOptions({ orchestrator: flash }, 'agy', agy, models), flash);
  assert.deepEqual(cleanSeat(flash, 'lead', models, false, true), flash);
  assert.deepEqual(cleanSeat(flash, 'developer', models), flash);
  const prefixed = { ...flash, model: 'agy:gemini-3.8-flash' };
  assert.deepEqual(cleanSeat(prefixed, 'developer', models), flash);
  assert.throws(() => cleanSeat({ ...prefixed, effort: 'xhigh' }, 'developer', models), { code: 'invalid-effort' });
  assert.deepEqual(cleanStoredSeats({ developer: prefixed }, ids), { developer: flash });
  assert.deepEqual(cleanStoredSeats({ orchestrator: flash }, ids), { orchestrator: flash });
});

test('project choices merge over global seat by seat including one orchestrator', () => {
  const defaults = defaultsFor(both), global = { orchestrator: seat('sonnet'), researcher: seat('haiku') };
  const project = { orchestrator: seat('gpt-next', 'medium', false), developer: seat('gpt-next') };
  const merged = effective(defaults, global, project);
  assert.deepEqual(merged.orchestrator, project.orchestrator);
  assert.equal(merged.researcher.model, 'haiku'); assert.equal(merged.developer.model, 'gpt-next');
  merged.designer.model = 'changed'; assert.equal(defaults.designer.model, 'sonnet');
});

test('the other-family lead uses its family default and an uninstalled family has no lead', () => {
  const models = fixture.catalog, map = { orchestrator: seat('sonnet', 'max') };
  assert.deepEqual(leadOptions(map, 'claude', both, models), map.orchestrator);
  assert.deepEqual(leadOptions(map, 'codex', both, models), seat('gpt-6.2-sol', 'high', true));
  map.orchestrator = seat('gpt-6.1-sol', 'medium', false);
  assert.deepEqual(leadOptions(map, 'codex', both, models), map.orchestrator);
  assert.deepEqual(leadOptions(map, 'claude', both, models), seat('opus'));
  assert.equal(leadOptions(map, 'claude', { codex: true }, models), null);
});

test('a saved SSH catalog choice survives the first read but a server refusal rules it out', () => {
  for (const [agent, model] of [['agy', 'gemini-3.8-flash'], ['codex', 'gpt-6.2-sol']]) {
    const map = { orchestrator: seat(model) }, installed = { claude: true, [agent]: false };
    const resolve = (remote, refusals) => leadConfiguration(map, 'orchestrator', installed, [], remote, refusals);
    assert.deepEqual(resolve(true).leads[agent], map.orchestrator);
    assert.deepEqual([resolve(false).leadAgent, resolve(true, { [agent]: 'Unavailable' }).leadAgent], [null, null]);
  }
});

test('routing IPC forwards saves and review actions with the exact contract arguments', async () => {
  const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
  const handlers = {}, calls = [], config = { roles: { researcher: seat('sonnet') } };
  const record = (...args) => { calls.push(args); return { ok: true }; };
  registerRoutingIpc({ handle: (name, fn) => handlers[name] = fn, routing: {
    seatsInfo: (...args) => { calls.push(args); return { lead: 'orchestrator' }; },
    setRouting: record, resolveRouting: record,
  } });
  assert.equal(handlers['routing:seats']('project', 'terminal').lead, 'orchestrator');
  assert.deepEqual(await handlers['routing:save']('project', 'p', config, null), { ok: true });
  assert.deepEqual(await handlers['routing:resolve']('p', 'keep', 'digest'), { ok: true });
  assert.deepEqual(calls, [['project', 'terminal', true], ['project', 'p', config, null], ['p', 'keep', 'digest']]);
});

test('a Codex list without a Sol gives the default its own default model, else its first; a chosen model stays', () => {
  const terra = { model: 'gpt-6.1-terra', efforts: ['low', 'medium'], defaultEffort: 'medium', fast: false }, luna = { ...terra, model: 'gpt-6.1-luna' };
  const codex = { codex: true }, gone = { ...terra, model: 'gpt-6.1-sol', listed: false };
  for (const [rows, model] of [[[gone, luna, { ...terra, isDefault: true }], terra.model], [[gone, luna, terra], luna.model]]) {
    const models = catalog(codex, rows), defaults = defaultsFor(codex, models, ['orchestrator', 'developer']);
    assert.deepEqual(defaults, { orchestrator: seat(model, 'medium'), developer: seat(model, 'medium') });
    assert.deepEqual(leadOptions({}, 'codex', codex, models), seat(model, 'medium'));
    const chosen = { orchestrator: seat('gpt-6.1-sol') };
    assert.equal(effective(defaults, chosen).orchestrator.model, 'gpt-6.1-sol');
    assert.equal(leadOptions(chosen, 'codex', codex, models).model, 'gpt-6.1-sol');
  }
  assert.equal(defaultsFor(codex, catalog(codex, [gone]), ['developer']).developer.model, 'gpt-6.1-sol', 'no list to take one from');
});

test('Codex defaults enable fast only when the selected catalog model declares fast support, and connectionSpec stays off', () => {
  const unsupported = catalog({ codex: true }, [{ model: 'gpt-6.2-sol', efforts: ['high'], fast: false }]);
  assert.deepEqual(defaultsFor({ codex: true }, unsupported, ['orchestrator', 'developer']), {
    orchestrator: seat('gpt-6.2-sol', 'high'), developer: seat('gpt-6.2-sol', 'high'),
  });
  assert.deepEqual(leadOptions({}, 'codex', { codex: true }, unsupported), seat('gpt-6.2-sol', 'high'));
  assert.equal(defaultsFor({ codex: true }, [], ['developer']).developer.fast, undefined);
  const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
  const inputs = createHostInputs({ store: { projects: [{ id: 'p', kind: 'local', path: process.cwd() }] } });
  assert.equal(inputs.connectionSpec('p').fast, false);
});
