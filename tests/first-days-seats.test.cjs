// The team settings of a new user's computer where not every program is in place: who can lead, and why a seat cannot run.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const ROWS = [{ model: 'gemini-3.8-flash', efforts: ['low', 'high'], defaultEffort: 'low' }], GONE = { installed: false }, READY = { installed: true, version: '1.0.0' };

function computer(t, { found = {}, answer = async () => ROWS } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-first-days-')), project = { id: 'p', path: path.join(dir, 'app') };
  fs.mkdirSync(project.path);
  const c = { found: { claude: GONE, codex: GONE, agy: GONE, ...found }, now: 1e9, reads: [], pending: [], answer };
  const probes = Object.fromEntries(['claude', 'codex', 'agy'].map(id => [id, () => { c.reads.push(id); return c.answer(); }]));
  const store = c.store = new RoutingStore({ dataDir: path.join(dir, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [project],
    getAgents: () => c.found, modelProbes: probes, now: () => c.now, report: assert.fail, changed: () => c.pending.push(c.info().catalogPending.agy) });
  c.info = () => store.seatsInfo('p');
  c.read = () => store.modelCatalog.pending.get('agy');
  c.tell = patch => { Object.assign(c.found, patch); store.agentsChanged(); };
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return c;
}

test('the only installed CLI can lead from the start though its models come from its list, which nobody waits for', async t => {
  const c = computer(t, { found: { agy: READY } });
  assert.equal(c.info().leadAgent, null);
  assert.equal(c.store.readLeadLists(), undefined);
  assert.equal(c.info().catalogPending.agy, true);
  await c.read();
  assert.deepEqual([c.info().leadAgent, c.info().effective.orchestrator.model, c.reads], ['agy', ROWS[0].model, ['agy']]);
  c.store.readLeadLists();
  assert.equal(c.read(), undefined, 'the list is there');
});

test('a CLI installed while the app is open has its list read at once, and the window hears that it is', async t => {
  const c = computer(t);
  c.tell({ agy: READY });
  assert.deepEqual([c.reads.length, c.pending], [0, [true]]);
  await c.read();
  assert.deepEqual([c.info().leadAgent, c.reads], ['agy', ['agy']]);
});

test('no program is started while another CLI can lead, may still be found, or the one that is there cannot run', t => {
  for (const found of [{ claude: READY }, { codex: READY }, { claude: { installed: null } }, { agy: { ...READY, reason: 'too_old' } }]) {
    const c = computer(t, { found: { agy: READY, ...found } });
    c.store.readLeadLists();
    assert.equal(c.read(), undefined, JSON.stringify(found));
  }
});

test('a list that could not be read is asked for again after a minute, so a sign-in is found without the team window', async t => {
  const c = computer(t, { found: { agy: READY }, answer: async () => { throw Object.assign(new Error('signed out'), { catalogCode: 'auth_required' }); } });
  c.store.readLeadLists();
  await c.read();
  assert.equal(c.info().catalogErrors.agy, 'auth_required');
  c.answer = async () => ROWS;
  c.now += 30_000;
  c.store.readLeadLists();
  assert.equal(c.read(), undefined, 'not sooner');
  c.now += 31_000;
  c.store.readLeadLists();
  await c.read();
  assert.deepEqual([c.info().leadAgent, c.reads.length], ['agy', 2]);
});

// What the team window makes of main's answer.
function shown(t, info, language = 'zh') {
  const held = value => [typeof value === 'function' ? value() : value, () => {}], noop = () => {};
  stubGlobals(t, { window: { agentrix: {} }, document: { documentElement: { dataset: {}, lang: '' } } });
  const load = rendererLoader({ react: { ...React, useState: held, useRef: current => ({ current }), useEffect: noop, useLayoutEffect: noop },
    'react-dom': {}, '@phosphor-icons/react': new Proxy({}, { get: () => noop }) }, /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/);
  load('src/shared/i18n.ts').applyLanguage(language);
  return load('src/features/agents/SeatsDialog.tsx').useCatalog({ info, projectId: 'p' });
}

test('the window says in the owner’s language why a model or a seat cannot run', t => {
  const states = { missing: [GONE, /未安装/], unknown: [{ installed: null }, /正在检查/],
    outdated: [{ ...READY, reason: 'too_old' }, /版本过低/], incomplete: [{ ...READY, incomplete: true }, /安装不完整/] };
  for (const [state, [claude, words]] of Object.entries(states)) {
    const c = computer(t, { found: { claude } }), info = c.info(), reasons = result => result.catalog.filter(row => row.family === 'claude').map(row => row.reason);
    assert.equal(info.cliStates.claude, state);
    assert.ok(reasons(shown(t, info)).length);
    for (const reason of reasons(shown(t, info))) assert.match(reason, words);
    for (const reason of reasons(shown(t, info, 'en'))) assert.doesNotMatch(reason, /\p{Script=Han}/u);
  }
  const c = computer(t, { found: { claude: READY } }), config = { conductor: true, roles: { qa: { enabled: true, model: 'not a model!', effort: 'high' } } };
  c.store.options.routing = { template: config };
  const issue = shown(t, c.store.seatsInfo('p')).info.issues.find(({ slot }) => slot === 'qa');
  assert.equal(issue.reason, '保存的模型「not a model!」不是有效的模型名，请选择一个模型。');
});

test('a server whose CLI gave no reason is told of in the owner’s language', t => {
  const c = computer(t), project = { id: 's', kind: 'ssh', ssh: 'host', path: '/srv' };
  c.store.getProjects = () => [project];
  c.store.translate = (_text, { agent }) => `${agent}: no models`;
  c.store.remoteCatalog(project).failures.set('codex', { at: c.now, code: 'no_models' });
  assert.equal(c.store.seatsInfo('s').remoteRefusals.codex, 'Codex: no models');
});
