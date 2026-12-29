// A model name written another way is the same model; one that is no name stops its role. Neither ever runs another model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const { cleanConfig, dispatchChoice } = require('../electron/features/routing/team-roles.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { parseSeatMap, writeSeatMap } = require('../electron/features/agents/call-seat.cjs');
const { canonicalModelId } = require('../electron/features/cli-adapters/registry.mjs');
const { modelKey } = require('../electron/features/dashboard/cost.cjs');
const seatsLib = require('../src/features/agents/routing-seats.ts');

const GUIDE_FILE = path.join(__dirname, '../resources/routing/model-routing.md');
const ENTRY = guideMetadata(fs.readFileSync(GUIDE_FILE, 'utf8'), 'model-routing');
const MODELS = [
  { model: 'gemini-4-neon', efforts: ['low', 'high'], fast: false }, { model: 'claude-opus-5-6', efforts: ['low', 'high'], fast: true },
  { model: 'gpt-6.2-sol', efforts: ['low', 'high'], fast: true },
];
const SPELLED = [['Gemini-4-Neon', 'gemini-4-neon', 'agy'], ['AGY:gemini-4-neon', 'gemini-4-neon', 'agy'], ['agy:Claude-Opus-5-6', 'agy:claude-opus-5-6', 'agy'],
  ['Opus', 'opus', 'claude'], ['Claude-Opus-5-6', 'claude-opus-5-6', 'claude'], [' gemini-4-neon\n', 'gemini-4-neon', 'agy']];
const NO_NAMES = [['Gemini 4 Neon', 'Gemini 4 Neon'], [5, '5'], [null, 'null'], ['', ''], ['m'.repeat(161), 'm'.repeat(30)], ['my model:', 'my model?']];

// A trusted project whose routing file is written by hand.
function handWritten(t, roles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-model-names-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = { id: 'p1', name: 'App', path: path.join(root, 'app') }, file = path.join(project.path, '.agentrix', 'routing.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, roles }));
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: GUIDE_FILE, getProjects: () => [project], getModels: () => MODELS,
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }), report: assert.fail });
  t.after(() => store.close());
  const { review, digest } = store.seatsInfo('p1', null, true).routing;
  assert.equal(store.resolveRouting('p1', 'apply', digest).ok, true);
  const save = change => {
    const { config, routing } = store.seatsInfo('p1');
    return store.setRouting('project', 'p1', { ...config, roles: { ...config.roles, ...change } }, routing.digest);
  };
  return { store, project, file, review, save, started: () => parseSeatMap(writeSeatMap(store.dispatchSeats('p1'))) };
}

test('capitals and outer spaces change no Antigravity or Claude model, in the window, the file and the start', t => {
  for (const [written, model, agent] of SPELLED) {
    const tag = JSON.stringify(written), { store, started, save, file } = handWritten(t, { orchestrator: { model: written, effort: 'high' }, qa: { enabled: true, model: written, effort: 'high' } });
    const info = store.seatsInfo('p1');
    assert.deepEqual([info.routing.state, info.effective.qa.model, info.leadAgent, store.leadOptions('p1', agent).model], ['trusted', model, agent, model], tag);
    assert.deepEqual([started().qa.model, started().qa.unavailable], [model, undefined], tag);
    assert.equal(save({ developer: { enabled: true } }).ok, true, tag);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).roles.qa.model, model, tag);
    const typed = seatsLib.assignCustom({ qa: { model: 'gpt-6.2-sol', effort: 'high' } }, 'qa', written.trim(), info.catalog);
    assert.equal(typed.map.qa.model, model, tag);
    assert.equal(seatsLib.seatOf({ model: written.trim(), effort: 'high' }, false).model, model, tag);
  }
  assert.equal(seatsLib.assignCustom({}, 'qa', 'AGY:Default', []).reason, 'not-a-model');
  assert.ok(seatsLib.sameModel([], 'Claude-Opus-5-6', 'claude-opus-5-6'));
  assert.equal(modelKey('AGY:Gemini-4-Neon'), modelKey('gemini-4-neon'));
});

test('a Codex or unknown name keeps its capitals', () => {
  for (const model of ['GPT-6.2-Sol', 'Vendor/Model-X', 'MyGemini-4', 'vendor:AGY:x']) {
    assert.equal(canonicalModelId(model), model);
    assert.equal(modelSeats.cleanSeat({ model, effort: 'high' }).model, model);
  }
});

test('a value that is no model name stops its role with a reason, and the rest of the file holds', t => {
  for (const [written, shown] of NO_NAMES) {
    const tag = JSON.stringify(written);
    const { store, started, review, save, file } = handWritten(t, { qa: { enabled: true, model: written, effort: 'high' }, developer: { enabled: true, model: 'gpt-6.2-sol', effort: 'low' } });
    const info = store.seatsInfo('p1'), seats = started(), reason = `The settings hold "${shown}", which is no model name.`, kept = `(${shown})`;
    assert.deepEqual([info.routing.state, info.effective.qa.model, info.effective.developer.effort], ['trusted', kept, 'low'], tag);
    assert.ok(seats.qa.unavailable.startsWith(reason), tag);
    assert.deepEqual([review.stopped, review.ignored], [[{ role: 'qa', field: 'model', value: shown }], []], tag);
    assert.deepEqual([seats.qa.model, seats.developer.unavailable], ['unreadable', undefined], tag);
    assert.deepEqual(info.issues.filter(issue => issue.slot === 'qa').map(issue => [issue.code, issue.reason]), [['cli-refused', seats.qa.unavailable]], tag);
    assert.equal(save({ developer: { enabled: true } }).ok, true, `${tag}: an unrelated save`);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).roles.qa.model, kept, tag);
    assert.equal(store.seatsInfo('p1').routing.state, 'trusted', tag);
    for (const model of [written, kept]) assert.equal(save({ reviewer: { enabled: true, model, effort: 'high' } }).code, 'invalid-model', `${tag}: another role`);
    const map = seatsLib.baselineFor(store.seatsInfo('p1'), 'project');
    assert.equal(seatsLib.firstRefusal(map, info.catalog, store.seatsInfo('p1').config.roles), null, tag);
    assert.equal(seatsLib.firstRefusal(map, info.catalog).code, 'invalid-model', tag);
    const repaired = seatsLib.assignModel(map, 'qa', 'gemini-4-neon', info.catalog);
    assert.equal(save({ qa: { enabled: true, ...repaired.map.qa } }).ok, true, `${tag}: repaired`);
    assert.deepEqual([started().qa.model, started().qa.unavailable], ['gemini-4-neon', undefined], tag);
  }
});

test('a conductor whose model is no name starts on no CLI’s default and moves nowhere', t => {
  const { store, save } = handWritten(t, { orchestrator: { model: 'Gemini 4 Neon', effort: 'high' } });
  const info = store.seatsInfo('p1');
  assert.equal(info.leadAgent, null, 'a running lead stays where it is');
  for (const agent of ['claude', 'agy', 'codex']) assert.equal(store.leadOptions('p1', agent).model, 'unreadable', agent);
  assert.equal(modelSeats.leadOptions(info.effective, 'codex', {}, [], 'orchestrator', true).model, 'unreadable', 'over SSH');
  assert.equal(save({ orchestrator: { model: 'claude-opus-5-6', effort: 'high' } }).ok, true);
  assert.equal(store.leadOptions('p1', 'claude').model, 'claude-opus-5-6');
});

test('template and old settings keep a stopped seat as it is; a seat without a model still takes its default', () => {
  const read = roles => cleanConfig({ roles }, ENTRY, null, { stored: true });
  for (const [written, shown] of NO_NAMES) {
    const first = read({ qa: { model: written, effort: 'high' } });
    assert.deepEqual([first.config.roles.qa.model, first.ignored], [`(${shown})`, []]);
    assert.deepEqual(read(first.config.roles).config, first.config, 'reading it again changes nothing');
  }
  assert.deepEqual(read({ qa: { effort: 'high' } }).ignored, ['roles.qa.seat']);
  assert.deepEqual(modelSeats.cleanStoredSeats({ qa: { model: 'bad model', effort: 'high' } }, ['qa']), {});
});

test('fast on a CLI without a fast mode goes to the start as off; a Codex or Claude speed stays as chosen', t => {
  for (const model of ['gemini-4-neon', 'gemini-9-new', 'agy:claude-opus-5-6']) for (const fast of [true, 'ultrafast']) {
    const { store, started } = handWritten(t, { orchestrator: { model, effort: 'high', fast }, qa: { enabled: true, model, effort: 'high', fast } }), seats = started();
    assert.deepEqual([seats.qa.fast, seats.qa.unavailable, seats.orchestrator.fast, store.leadOptions('p1', 'agy').fast], [false, undefined, false, false], model);
    assert.deepEqual(store.seatsInfo('p1').issues.filter(issue => issue.slot === 'qa' && issue.code === 'fast-unsupported').map(issue => issue.substitute), [false], model);
    assert.equal(dispatchChoice({ model, effort: 'high', fast }, null, true).fast, false, 'over SSH');
  }
  for (const model of ['gpt-6.2-sol', 'gpt-9-new', 'claude-opus-5-6', 'claude-opus-9']) {
    assert.equal(handWritten(t, { qa: { enabled: true, model, effort: 'high', fast: true } }).started().qa.fast, true, model);
  }
  assert.equal(dispatchChoice({ model: 'gpt-9-new', effort: 'high', fast: 'ultrafast' }, null, true).fast, 'ultrafast');
});
