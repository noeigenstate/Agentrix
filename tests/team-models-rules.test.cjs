// One rule for a speed or depth a model has lost: what is asked of the CLI, and what is told about it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModelCatalog, modelRow } = require('../electron/features/routing/model-catalog.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const { buildSeatSnapshot, cleanConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const { readRouting, reviewFile } = require('../electron/features/routing/project-routing.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { liveSeatMap, writeSeatMap, SEAT_BYTES } = require('../electron/features/agents/call-seat.cjs');
const { withMemberPresence } = require('../electron/features/native-session/service-availability.cjs');

const ENTRY = guideMetadata(fs.readFileSync(path.join(__dirname, '../resources/routing/model-routing.md'), 'utf8'), 'model-routing');
const CLIS = { claude: true, codex: true };
const ROWS = modelSeats.catalog(CLIS, [
  { model: 'gpt-6.2-sol', efforts: ['low', 'high'], defaultEffort: 'low', serviceTiers: ['fast'] },
  { model: 'gpt-6.1-sol', efforts: ['low', 'high'], serviceTiers: [] },
  { model: 'claude-haiku-4-5', displayName: 'Haiku 4.5', supportsEffort: false },
]);
const seat = (model, effort = 'high', fast) => ({ model, effort, ...(fast !== undefined && { fast }) });
const start = (choice, options) => buildSeatSnapshot({ developer: choice }, ROWS, [], options).developer;
const lead = (choice, agent = 'codex') => modelSeats.leadOptions({ orchestrator: choice }, agent, CLIS, ROWS);
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-models-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a speed the model has lost is lowered to the best it still has, alike for role and lead, and the start says from what to what', () => {
  for (const [model, from, to] of [['gpt-6.2-sol', 'ultrafast', true], ['gpt-6.1-sol', 'ultrafast', false], ['gpt-6.1-sol', true, false]]) {
    const choice = seat(model, 'high', from), told = { fast: { from, to } };
    for (const started of [start(choice), lead(choice)]) assert.deepEqual([started.fast, started.lowered], [to, told], `${model} ${from}`);
    assert.equal(modelSeats.seatIssues({ developer: choice }, ROWS).find(issue => issue.code === 'fast-unsupported').substitute, to, 'the window says the same');
    assert.equal(choice.fast, from, 'the choice itself is kept');
  }
  for (const [model, fast] of [['gpt-9-new', 'ultrafast'], ['gpt-9-new', true], ['gpt-6.2-sol', true], ['gpt-6.1-sol', false]]) {
    const choice = seat(model, 'high', fast);
    for (const started of [start(choice), lead(choice)]) assert.deepEqual([started.fast, started.lowered], [fast, undefined], `${model} ${fast} is sent as chosen`);
  }
});

test('a lead whose model lost its depth opens on the model’s default depth and says so; a role is refused with the supported list', () => {
  const choice = seat('gpt-6.2-sol', 'max'), issues = modelSeats.seatIssues({ orchestrator: choice, developer: choice }, ROWS);
  const told = { effort: { from: 'max', to: 'low' } };
  assert.deepEqual(lead(choice), { ...choice, effort: 'low', lowered: told });
  assert.deepEqual(issues.map(issue => [issue.slot, issue.code, issue.substitute]),
    [['orchestrator', 'effort-unsupported', 'low'], ['developer', 'effort-unsupported', undefined]]);
  const seats = buildSeatSnapshot({ orchestrator: choice, developer: choice }, ROWS, [], { issues });
  assert.deepEqual([seats.orchestrator.effort, seats.orchestrator.lowered, seats.orchestrator.unavailable], ['low', told, undefined]);
  assert.deepEqual([seats.developer.effort, seats.developer.lowered, seats.developer.unavailable],
    ['max', undefined, 'gpt-6.2-sol does not support effort "max" (supported: low, high).']);
  assert.deepEqual(lead(seat('gpt-9-new', 'max')), seat('gpt-9-new', 'max'), 'no list has ruled it out');
});

test('a notice that would push the seat file over its limit is left out before the file grows unreadable', () => {
  const map = Object.fromEntries(Array.from({ length: 160 }, (_, index) => [`x-role-${index}`, seat('gpt-6.1-sol', 'high', true)]));
  const seats = buildSeatSnapshot(map, ROWS, []);
  assert.deepEqual([seats['x-role-0'].fast, seats['x-role-0'].lowered], [false, undefined]);
  assert.ok(Buffer.byteLength(writeSeatMap(seats)) <= SEAT_BYTES);
});

test('a model that reports no depths offers only "default"; a list that does not mention depths stays unknown', t => {
  const none = [{ model: 'claude-haiku-4-5', supportsEffort: false }, { model: 'claude-haiku-4-5', supportedEffortLevels: [] },
    { model: 'gpt-6.1-mini', supportedReasoningEfforts: [] }];
  for (const raw of none) {
    const { efforts, defaultEffort, effortsReason } = modelRow(raw);
    assert.deepEqual([efforts, defaultEffort, effortsReason], [['default'], 'default', undefined], JSON.stringify(raw));
  }
  // A session fills in an empty `efforts` for a list that named none.
  for (const raw of [{ model: 'claude-haiku-4-5' }, { model: 'claude-haiku-4-5', efforts: [] }]) assert.equal(modelRow(raw).effortsReason, 'unknown');

  const saved = seat('claude-haiku-4-5');
  assert.throws(() => modelSeats.cleanSeat(saved, 'developer', ROWS), { code: 'invalid-effort' });
  assert.equal(modelSeats.cleanSeat({ ...saved, effort: 'default' }, 'developer', ROWS).effort, 'default');
  assert.deepEqual(modelSeats.seatIssues({ developer: saved }, ROWS).map(issue => [issue.code, issue.efforts]), [['effort-unsupported', ['default']]]);
  assert.deepEqual(lead(saved, 'claude'), { ...saved, effort: 'default', lowered: { effort: { from: 'high', to: 'default' } } });

  const dataDir = tempDir(t), models = new ModelCatalog({ dataDir }), model = 'claude-haiku-4-5';
  const efforts = catalog => catalog.rows().find(row => row.model === model).efforts;
  models.accept('claude', [{ model, supportedEffortLevels: ['low', 'high'] }]);
  models.accept('claude', [{ model, supportsEffort: false }]);
  assert.deepEqual(efforts(models), ['default'], 'the report replaces the depths read before');
  models.accept('claude', [{ model, efforts: [] }]);
  assert.deepEqual(efforts(new ModelCatalog({ dataDir })), ['default'], 'and stays, also after a restart');
});

test('a default nobody chose takes a depth its model has', () => {
  const rows = modelSeats.catalog({ claude: true }, [{ value: 'sonnet', displayName: 'Sonnet', supportsEffort: false }]);
  const defaults = modelSeats.defaultsFor({ claude: true }, rows, ['orchestrator', 'designer', 'docs']);
  assert.deepEqual(defaults.designer, seat('sonnet', 'default'));
  const { effective } = resolveTeam(ENTRY, { roles: { docs: { enabled: true } } }, defaults);
  assert.deepEqual(effective.docs, seat('sonnet', 'default'));
});

test('an unreadable value goes to the seat file as written for the refusal, never as what the CLI is asked for', t => {
  const boot = path.join(tempDir(t), 'boot.json');
  for (const [raw, asked, written] of [
    [seat('gpt-6.1-sol', 'very high'), ['gpt-6.1-sol', 'unreadable', undefined], { effort: 'very high' }],
    [seat('bad model'), ['unreadable', 'high', undefined], { model: 'bad model' }],
    [seat('gpt-6.1-sol', 'high', 'turbo'), ['gpt-6.1-sol', 'high', false], { fast: 'turbo' }],
  ]) {
    const { config } = cleanConfig({ roles: { developer: { enabled: true, ...raw } } }, ENTRY, ROWS, { stored: true });
    const { enabled, ...choice } = config.roles.developer;
    fs.writeFileSync(boot + '.seats', writeSeatMap({ developer: start(choice) }));
    const { model, effort, fast, unavailable, ...rest } = liveSeatMap(boot).developer;
    assert.deepEqual([[model, effort, fast], rest.written], [asked, written]);
    assert.ok(unavailable.includes(`"${Object.values(written)[0]}"`));
  }
  assert.equal(start(seat('gpt-6.1-sol')).written, undefined);
});

test('a save refuses Antigravity’s own orchestration names as the window does; a stored one is still read', () => {
  for (const model of ['gemini-pro-orchestrator', 'agy:gemini-pro-orchestrator-high']) {
    assert.throws(() => modelSeats.cleanSeat(seat(model), 'developer', ROWS), { code: 'invalid-model' }, model);
    assert.doesNotThrow(() => modelSeats.cleanSeat(seat(model), 'developer', ROWS, true), model);
  }
});

test('the review of a project file says why a seat is left out and what a lost speed or depth becomes', t => {
  const root = fs.realpathSync(tempDir(t)), defaults = modelSeats.defaultsFor(CLIS, ROWS, ENTRY.seats);
  fs.mkdirSync(path.join(root, '.agentrix'));
  const review = roles => {
    fs.writeFileSync(path.join(root, '.agentrix/routing.json'), JSON.stringify({ format: 'agentrix-routing', version: 2, roles }));
    const file = readRouting(root, ENTRY, ROWS, defaults);
    return reviewFile(file, 'changed', resolveTeam(ENTRY, file.config, defaults), resolveTeam(ENTRY, { roles: {} }, defaults), ROWS);
  };
  const bare = review({ developer: { enabled: true, effort: 'low' }, qa: { enabled: true, fast: true } });
  assert.deepEqual([bare.noModel, bare.ignored, bare.stopped], [['developer', 'qa'], [], []], 'they run on their default model');
  const lost = review({ orchestrator: seat('gpt-6.2-sol', 'max'), developer: { enabled: true, ...seat('gpt-6.2-sol', 'high', 'ultrafast') },
    qa: { enabled: true, ...seat('gpt-6.1-sol', 'high', true) }, reviewer: { enabled: true, ...seat('gpt-6.2-sol', 'max') } });
  assert.deepEqual(lost.adjusted.toSorted((a, b) => a.role.localeCompare(b.role)), [
    { role: 'developer', model: 'gpt-6.2-sol', fast: { from: 'ultrafast', to: true } },
    { role: 'orchestrator', model: 'gpt-6.2-sol', effort: { from: 'max', to: 'low' } },
    { role: 'qa', model: 'gpt-6.1-sol', fast: { from: true, to: false } },
  ]);
  assert.deepEqual([lost.stopped, lost.ignored], [[{ role: 'reviewer', field: 'effort', value: 'max', model: 'gpt-6.2-sol', efforts: ['low', 'high'] }], []]);
  assert.deepEqual(lost.flags.filter(flag => flag.code === 'fast-on').map(flag => flag.role), ['developer'], 'fast is announced only where it runs');
});

test('a role whose depth or model is refused is not shown online; its lead and a running role are', () => {
  const seats = { lead: seat('gpt-6.2-sol', 'max'), lost: seat('gpt-6.2-sol', 'max'), named: seat('(bad model)'), word: seat('gpt-6.2-sol', 'very high'),
    speed: seat('gpt-6.2-sol', 'high', 'turbo'), busy: seat('gpt-6.2-sol', 'max'), fine: seat('gpt-6.2-sol') };
  const roles = Object.keys(seats).map(id => ({ id }));
  const session = { projectId: 'p', terminalId: 't', status: 'running', cliActive: true, bootstrapFile: 'boot.json',
    calls: { calls: new Map([['c', { dispatch: true, seat: 'busy' }]]) } };
  const info = { lead: 'lead', roles, currentRoles: roles, effective: seats, current: seats, catalog: ROWS };
  const shown = facts => withMemberPresence(info, { id: 'p' }, 't', new Map([['t', session]]), facts);
  const online = shown(() => ({ state: 'online' })), refused = { state: 'offline', reason: 'model_unavailable' };
  for (const list of [online.roles, online.currentRoles]) {
    const presence = Object.fromEntries(list.map(role => [role.id, role.presence]));
    for (const id of ['lost', 'named', 'word', 'speed']) assert.deepEqual(presence[id], refused, id);
    for (const id of ['lead', 'busy', 'fine']) assert.deepEqual(presence[id], { state: 'online' }, id);
  }
  const missing = { state: 'offline', reason: 'not_installed' };
  assert.deepEqual(shown(() => missing).roles.find(role => role.id === 'lost').presence, missing, 'a CLI that is missing is told first');
  assert.deepEqual(shown(() => ({ state: 'offline', reason: 'no_lead' })).roles.find(role => role.id === 'lost').presence, refused);
});
