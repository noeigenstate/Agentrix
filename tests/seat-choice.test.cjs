const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { ModelCatalog, modelRow, mergeModelRow } = require('../electron/features/routing/model-catalog.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const { cleanConfig, compactConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const { parseSeatMap, writeSeatMap } = require('../electron/features/agents/call-seat.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { roleIds } = require('../electron/features/routing/role-defaults.cjs');
const seatsLib = require('../src/features/agents/routing-seats.ts');

const GUIDE_FILE = path.join(__dirname, '../resources/routing/model-routing.md');
const ENTRY = guideMetadata(fs.readFileSync(GUIDE_FILE, 'utf8'), 'model-routing');
const PROVIDERS = [
  { id: 'claude', model: 'claude-opus-5-5', alt: 'claude-sonnet-5-5', label: 'Opus 5.5', depths: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'agy', model: 'gemini-4-neon', alt: 'gemini-4-carbon', label: 'Gemini 4 Neon', depths: ['low', 'medium', 'high', 'xhigh', 'default'] },
  { id: 'codex', model: 'gpt-6.2-sol', alt: 'gpt-6.1-sol', label: 'GPT-6.2-Sol', depths: ['low', 'medium', 'high', 'xhigh'] },
];
const STATES = ['ready', 'missing', 'unknown', 'signed-out', 'empty-list', 'no-depth', 'unlisted'];
const SLOTS = ['orchestrator', 'developer'];

globalThis.document ??= { documentElement: { dataset: {}, lang: '' }, getElementById: () => null };
const relative = /^\.{1,2}\/(?!.*\.(?:json|css|mjs|cjs)$)/;
const icons = new Proxy({}, { get: () => () => React.createElement('svg') });
const load = rendererLoader({
  '@phosphor-icons/react': icons,
  'react-dom': { createPortal: node => node, flushSync: run => run() },
  './TeamMemoryTab': { TeamMemoryTab: () => null },
  '../native-session/native-store.ts': { resolveSwitch: own => own, useNativeEntry: () => undefined },
}, relative);
load('src/shared/i18n.ts').applyLanguage('zh');
const { SeatsDialog } = load('src/features/agents/SeatsDialog.tsx');

function renderDialog(info) {
  return renderToStaticMarkup(React.createElement(SeatsDialog, { info, projectId: 'p1', terminalId: 't1', onClose() {}, onError() {} }));
}

function cardHtml(html, slot) {
  const marker = `data-seat="${slot}"`, start = html.indexOf(marker);
  assert.ok(start >= 0, `card ${slot} should render`);
  const end = html.indexOf('</article>', start);
  return html.slice(start, end);
}

function makeEnv(t, state, provider, depth) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-seat-choice-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const dataDir = path.join(root, 'profile'), projectDir = path.join(root, 'app');
  fs.mkdirSync(projectDir, { recursive: true });
  const projects = [{ id: 'p1', name: 'App', path: projectDir }];
  const allReady = () => ({ claude: { installed: true }, agy: { installed: true }, codex: { installed: true } });
  const fullCatalog = () => PROVIDERS.map(item => ({ model: item.model, label: item.label, efforts: item.depths, defaultEffort: 'high', fast: item.id === 'codex' }));
  let currentAgents = allReady(), currentModels = fullCatalog();
  const makeStore = (probes = {}) => new RoutingStore({
    dataDir, guideFile: GUIDE_FILE, getProjects: () => projects,
    getAgents: () => currentAgents, getModels: () => currentModels, modelProbes: probes,
  });
  const setState = async store => {
    const others = Object.fromEntries(PROVIDERS.filter(item => item.id !== provider.id).map(item => [item.id, { installed: true }]));
    const otherRows = fullCatalog().filter(row => row.model !== provider.model);
    if (state === 'ready') { currentAgents = allReady(); currentModels = fullCatalog(); return; }
    if (state === 'missing') { currentAgents = { ...others, [provider.id]: { installed: false } }; currentModels = otherRows; return; }
    if (state === 'unknown') { currentAgents = others; currentModels = otherRows; return; }
    if (state === 'signed-out') {
      currentAgents = allReady(); currentModels = otherRows;
      store.modelCatalog.fail(provider.id, 'auth_required');
      return;
    }
    if (state === 'empty-list') {
      currentAgents = allReady(); currentModels = otherRows;
      store.modelCatalog.accept(provider.id, []);
      return;
    }
    if (state === 'no-depth') {
      const reduced = depth === 'low' ? ['high'] : ['low'];
      currentAgents = allReady();
      currentModels = [...otherRows, { model: provider.model, label: provider.label, efforts: reduced, defaultEffort: reduced[0], fast: provider.id === 'codex' }];
      return;
    }
    if (state === 'unlisted') {
      currentAgents = allReady();
      currentModels = [...otherRows, { model: provider.alt, label: provider.alt, efforts: ['low', 'high'], defaultEffort: 'high', fast: provider.id === 'codex' }];
    }
  };
  return { projects, makeStore, setState };
}

const EXPECTED_ISSUE = {
  ready: null, missing: 'cli-missing', unknown: 'cli-unknown', 'signed-out': 'auth-required',
  'empty-list': 'catalog-empty', 'no-depth': 'effort-unsupported', unlisted: 'model-unlisted',
};
// The start itself finds a program that is missing or signed out: the seat file refuses only a role's depth the model's list lacks,
// and a lead opens at the model's default depth instead.
const BLOCKED_STATES = new Set(['no-depth']);

test('table: chosen model and depth survive save, restart and dialog across conductor/role, providers, depths and CLI states', async t => {
  for (const slot of SLOTS) {
    for (const provider of PROVIDERS) {
      for (const state of STATES) {
        const depths = state === 'ready' || state === 'missing' || state === 'no-depth' ? provider.depths : ['xhigh'];
        for (const depth of depths) {
          const tag = `${slot}/${provider.id}/${depth}/${state}`;
          const env = makeEnv(t, state, provider, depth);
          const first = env.makeStore();
          t.after(() => first.close());
          const roles = {
            orchestrator: slot === 'orchestrator' ? { model: provider.model, effort: depth } : { model: 'opus', effort: 'high' },
            developer: { enabled: true, ...(slot === 'developer' ? { model: provider.model, effort: depth } : {}) },
          };
          const lowers = slot === 'orchestrator' && BLOCKED_STATES.has(state), started = lowers ? depth === 'low' ? 'high' : 'low' : depth;
          const saved = first.setRouting('project', 'p1', { conductor: true, roles }, null);
          assert.equal(saved.ok, true, `${tag}: save must succeed`);
          first.close();

          const restarted = env.makeStore();
          t.after(() => restarted.close());
          await env.setState(restarted);
          const info = restarted.seatsInfo('p1', null, true);
          assert.equal(info.effective[slot].model, provider.model, `${tag}: model never replaced`);
          assert.equal(info.effective[slot].effort, depth, `${tag}: depth never lowered`);
          if (slot === 'orchestrator') {
            const lead = ['missing', 'unknown'].includes(state) ? null : provider.id;
            assert.equal(info.leadAgent, lead, `${tag}: only a CLI not found here takes no lead, and none swaps to another CLI`);
            const { model, effort } = restarted.leadOptions('p1', provider.id);
            assert.deepEqual([model, effort], [provider.model, started], `${tag}: the start gets the choice`);
          }
          const slotIssues = info.issues.filter(item => item.slot === slot);
          const expectedCode = EXPECTED_ISSUE[state];
          if (!expectedCode) assert.deepEqual(slotIssues, [], `${tag}: ready state has no issue`);
          else assert.equal(slotIssues[0]?.code, expectedCode, `${tag}: expected issue ${expectedCode}`);

          const dispatch = restarted.dispatchSeats('p1');
          assert.equal(dispatch[slot].model, provider.model, `${tag}: seat map keeps model`);
          assert.equal(dispatch[slot].effort, started, `${tag}: seat map keeps depth`);
          assert.deepEqual(dispatch[slot].lowered, lowers ? { effort: { from: depth, to: started } } : undefined, `${tag}: only a lost depth of the lead is lowered`);
          if (BLOCKED_STATES.has(state) && !lowers) assert.ok(dispatch[slot].unavailable, `${tag}: blocked seat carries reason`);
          else assert.equal(dispatch[slot].unavailable, undefined, `${tag}: non-blocked seat stays launchable`);

          const launched = restarted.launch(env.projects[0]);
          const guideRow = launched.guide.text.split('\n').find(line => line.startsWith(`| ${slot} |`));
          assert.ok(guideRow.includes(`${provider.model} · ${started}`), `${tag}: guide names the model and depth that run`);

          const card = cardHtml(renderDialog(info), slot);
          assert.ok(card.includes(provider.label) || card.includes(provider.model), `${tag}: dialog shows chosen model`);
          assert.doesNotMatch(card, lowers ? /无法运行/ : /回退|实际使用|Falls back/, `${tag}: dialog tells an adjusted depth only where the start lowers one`);
          if (lowers) assert.match(cardHtml(renderDialog({ ...info, issues: [] }), slot), /已调整 · /, `${tag}: the dialog’s own check says the same`);
          const hasWarn = card.includes('seats-state is-warn');
          assert.equal(hasWarn, Boolean(expectedCode), `${tag}: dialog warning matches state`);
          if (state === 'ready' && provider.id === 'agy' && depth === 'xhigh') {
            assert.match(card, /超高/, `${tag}: dialog renders xhigh`);
          }
        }
      }
    }
  }
});

test('choice loss paths: cleanStoredSeats, seatOf, model-only file, standalone role, copy, swap and partial-CLI save', t => {
  // 1. cleanStoredSeats keeps the model and what was written beside it.
  const salvaged = modelSeats.cleanStoredSeats({
    orchestrator: { model: 'agy:gemini-4-neon', effort: '???', fast: 'nope', ultracode: 'yes' },
    developer: { model: 'gpt-6.2-sol' },
  }, ['orchestrator', 'developer']);
  assert.deepEqual(salvaged.orchestrator, { model: 'gemini-4-neon', effort: '???', fast: 'nope' });
  assert.deepEqual(salvaged.developer, { model: 'gpt-6.2-sol', effort: 'high' });

  // 2. Model-only role file & seatOf preserve chosen model with default effort.
  const { config: cleaned, ignored } = cleanConfig({ roles: { developer: { enabled: true, model: 'agy:gemini-4-neon' } } }, ENTRY, [], { stored: true, file: true });
  assert.deepEqual(ignored, []);
  assert.deepEqual(cleaned.roles.developer, { enabled: true, model: 'gemini-4-neon', effort: 'high' });
  assert.deepEqual(seatsLib.seatOf({ model: 'agy:gemini-4-neon' }, false), { model: 'gemini-4-neon', effort: 'high' });

  // 3. A role without its own model runs with Developer's in main and in the draft, and a choice equal to it stays a choice.
  const both = { claude: true, codex: true };
  const defaults = modelSeats.defaultsFor(both, modelSeats.catalog(both, [{ model: 'gpt-6.2-sol', fast: true }]), roleIds(ENTRY));
  const customCfg = {
    roles: {
      developer: { enabled: true, model: 'gemini-4-neon', effort: 'xhigh' },
      'x-audit': { name: 'Audit', definition: { description: 'Audit builds', access: 'read' }, enabled: true },
      'x-fixed': { name: 'Fixed', definition: { description: 'Fixed model', access: 'read' }, enabled: true, model: 'gemini-4-neon', effort: 'xhigh' },
    },
  };
  const team = resolveTeam(ENTRY, customCfg, defaults);
  const { enabled, ...developerSeat } = customCfg.roles.developer;
  assert.deepEqual(team.effective['x-audit'], developerSeat);
  assert.deepEqual(team.roles.find(role => role.id === 'x-audit').defaultSeat, developerSeat);
  const compacted = compactConfig(ENTRY, customCfg, defaults);
  assert.equal(compacted.roles['x-fixed'].model, 'gemini-4-neon');
  assert.equal(compacted.roles['x-fixed'].effort, 'xhigh');
  const draftRoles = seatsLib.draftRoles({ roles: team.roles, shippedOrder: team.shippedOrder, defaults, template: { roles: {} } }, customCfg);
  assert.deepEqual(seatsLib.resolveDraftSeats(defaults, draftRoles, customCfg)['x-audit'], developerSeat);
  assert.equal(seatsLib.cleanDraft({ roles: team.roles, shippedOrder: team.shippedOrder, defaults, template: { roles: {} }, config: customCfg, catalog: [] }, customCfg).roles['x-fixed'].model, 'gemini-4-neon');

  // 4. Swapping works with unlisted/offline models and never lowers depth or drops fast.
  const swapped = seatsLib.swapSlots({
    developer: { model: 'gemini-4-neon', effort: 'xhigh' },
    qa: { model: 'gpt-6.2-sol', effort: 'xhigh', fast: true },
  }, 'developer', 'qa', []);
  assert.equal(swapped.ok, true);
  assert.deepEqual(swapped.map.developer, { model: 'gpt-6.2-sol', effort: 'xhigh', fast: true });
  assert.deepEqual(swapped.map.qa, { model: 'gemini-4-neon', effort: 'xhigh' });

  // 5. Saving an unrelated edit when a CLI is missing never strips an explicit saved seat matching the temporary default.
  const info = {
    roles: team.roles, shippedOrder: team.shippedOrder, defaults: { ...defaults, developer: { model: 'opus', effort: 'high' } },
    template: { roles: {} }, config: { roles: { developer: { enabled: true, model: 'opus', effort: 'high' } } },
    catalog: [], installed: { claude: true, codex: false, agy: false },
  };
  const draft = { roles: { developer: { enabled: true, model: 'opus', effort: 'high' }, reviewer: { enabled: true } } };
  const cleanedDraft = seatsLib.cleanDraft(info, draft);
  assert.equal(cleanedDraft.roles.developer.model, 'opus');
  assert.equal(cleanedDraft.roles.developer.effort, 'high');

  // 6. Copying (spawnRole) keeps explicit seat, allowedEffortsFor keeps xhigh unless a live listed row lacks it,
  //    and MainModel never pretends to switch to another CLI's default when the configured lead CLI is unavailable.
  const { spawnRole } = load('src/features/agents/RoleEditor.tsx');
  const devRole = team.roles.find(role => role.id === 'developer');
  const spawned = spawnRole('x-developer-2', devRole, team.roles, seatsLib.seatOf({ model: 'agy:gemini-4-neon', effort: 'xhigh' }, false));
  assert.equal(spawned.model, 'gemini-4-neon');
  assert.equal(spawned.effort, 'xhigh');
  assert.equal(seatsLib.allowedEffortsFor('gemini-4-neon', [{ model: 'gemini-4-neon', family: 'agy', efforts: ['low', 'high'], listed: false }]).includes('xhigh'), true);
  assert.equal(seatsLib.allowedEffortsFor('gemini-4-neon', [{ model: 'gemini-4-neon', family: 'agy', efforts: ['low', 'high'], available: true, listed: true }]).includes('xhigh'), false);

  const { useLeadSwitch } = load('src/features/agents/MainModel.tsx');
  const terminal = { id: 't1', sessionId: 's1', agent: 'claude', cliActive: true, prompts: [], agentUsage: { model: 'claude-sonnet-5-5' } };
  const blockedSeats = {
    conductor: true, lead: 'orchestrator', leadAgent: null,
    leads: { claude: { model: 'opus', effort: 'high' }, agy: null, codex: null },
    effective: { orchestrator: { model: 'gemini-4-neon', effort: 'xhigh' } }, catalog: [],
  };
  let switchLine;
  renderToStaticMarkup(React.createElement(() => { switchLine = useLeadSwitch(terminal, blockedSeats); return null; }));
  assert.equal(switchLine, null);
});

test('speeds are kept or refused, never lowered, by the dialog and main alike; an unread speed and a role that is off do not block saving', () => {
  const rows = modelSeats.catalog({ claude: true, codex: true }, [{ model: 'gpt-6.2-sol', efforts: ['high'], fast: true }]);
  const both = seat => {
    const refusal = seatsLib.firstRefusal({ developer: seat }, rows)?.code ?? null;
    let code = null;
    try { cleanConfig({ roles: { developer: { enabled: true, ...seat } } }, ENTRY, rows); } catch (error) { code = error.code; }
    assert.equal(refusal, code, JSON.stringify(seat));
    return code;
  };
  assert.equal(both({ model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' }), 'fast-not-allowed');
  assert.equal(both({ model: 'opus', effort: 'high', fast: true }), null);
  for (const model of ['foo:', 'https://x.io/m', 'default']) assert.equal(both({ model, effort: 'high' }), 'invalid-model', model);
  const off = { roles: { developer: { enabled: false, model: 'gpt-6.2-sol', effort: 'max' } } };
  assert.deepEqual(compactConfig(ENTRY, cleanConfig(off, ENTRY, rows).config), off);
  assert.deepEqual(cleanConfig(off, ENTRY, rows, { stored: true, file: true }).ignored, []);
});

test('typed names that are no model are refused, and an alias names the release main starts', () => {
  const type = model => seatsLib.assignCustom({ developer: { model: 'opus', effort: 'high' } }, 'developer', model, []);
  for (const model of ['foo:', 'https://x.io/m', 'default', 'gemini-pro-orchestrator']) assert.equal(type(model).reason, 'not-a-model', model);
  assert.equal(type('gpt-9-new').ok, true);
  const rows = modelSeats.catalog({ claude: true }, [{ model: 'claude-opus-5-5', alias: 'opus' }, { model: 'claude-opus-6' }]);
  assert.equal(modelSeats.concreteAlias('opus', rows), 'claude-opus-5-5');
  assert.equal(load('src/shared/model-name.ts').aliasTarget(rows, 'opus'), 'claude-opus-5-5');
  assert.deepEqual(modelSeats.seatIssues({ developer: { model: 'gpt-9-new', effort: 'high', fast: 'ultrafast' } }, rows)
    .filter(issue => issue.code === 'fast-unsupported'), []);
});

test('depth preservation: incomplete, default-only, empty or duplicate lists never strip xhigh; real drops are reported honestly', t => {
  // Normalization handles case/whitespace/object items and preserves xhigh.
  const normalized = modelRow({ model: 'agy:gemini-4-neon', efforts: [' LOW ', { value: 'XHIGH' }], defaultEffort: 'HIGH' });
  assert.deepEqual(normalized.efforts, ['low', 'xhigh', 'high']);
  assert.equal(normalized.defaultEffort, 'high');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-depth-keep-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  const cat = new ModelCatalog({ dataDir: dir, now: () => 1000 });
  cat.accept('agy', [
    { model: 'agy:gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { model: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['default'] },
  ]);
  assert.deepEqual(cat.rows().find(row => row.model === 'gemini-4-neon').efforts, ['low', 'medium', 'high', 'xhigh']);

  // Degraded default-only read, missing efforts, and empty list never strip xhigh.
  cat.accept('agy', [{ model: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['default'] }]);
  assert.deepEqual(cat.rows().find(row => row.model === 'gemini-4-neon').efforts, ['low', 'medium', 'high', 'xhigh']);
  cat.accept('agy', [{ model: 'gemini-4-neon', label: 'Gemini 4 Neon' }]);
  assert.deepEqual(cat.rows().find(row => row.model === 'gemini-4-neon').efforts, ['low', 'medium', 'high', 'xhigh']);
  cat.accept('agy', []);
  assert.equal(cat.errors().agy, 'no_models');
  assert.deepEqual(cat.rows().find(row => row.model === 'gemini-4-neon').efforts, ['low', 'medium', 'high', 'xhigh']);

  // An authoritative non-default list without xhigh updates the row and reports effort-unsupported instead of lowering.
  cat.accept('agy', [{ model: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'], defaultEffort: 'high' }]);
  assert.deepEqual(cat.rows().find(row => row.model === 'gemini-4-neon').efforts, ['low', 'high']);
  const rows = modelSeats.catalog({ agy: true }, cat.rows());
  const seat = { model: 'gemini-4-neon', effort: 'xhigh' };
  assert.deepEqual(modelSeats.resolveSeat(seat, null, { agy: true }, rows), seat);
  assert.equal(modelSeats.seatIssues({ developer: seat }, rows)[0].code, 'effort-unsupported');
  assert.deepEqual(mergeModelRow(normalized, modelRow({ model: 'gemini-4-neon', efforts: ['default'] }), { model: 'gemini-4-neon', efforts: ['default'] }).efforts, ['low', 'xhigh', 'high']);
});

test('unchosen seats still get defaults and SSH projects keep their own remote model list', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-ssh-seat-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'profile');
  const projects = [{ id: 'ssh', name: 'Remote', kind: 'ssh', ssh: 'dev@host', path: '/srv/app' }];
  const store = new RoutingStore({
    dataDir, guideFile: GUIDE_FILE, getProjects: () => projects,
    getAgents: () => ({ claude: { installed: true }, codex: { installed: false }, agy: { installed: false } }),
    readRemoteModels: async (_id, agent) => agent === 'agy'
      ? [{ model: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' }]
      : [{ model: 'gpt-6.2-sol', efforts: ['low', 'high', 'xhigh'], fast: true }],
  });
  t.after(() => store.close());
  await store.refreshSeats('ssh', null, 'manual');
  assert.equal(store.setRouting('project', 'ssh', { conductor: true, roles: { developer: { enabled: true, model: 'gemini-4-neon', effort: 'xhigh' } } }, null).ok, true);
  const info = store.seatsInfo('ssh');
  assert.equal(info.effective.developer.model, 'gemini-4-neon');
  assert.equal(info.effective.developer.effort, 'xhigh');
  assert.equal(info.issues.filter(issue => issue.slot === 'developer').length, 0);
  assert.ok(info.effective.orchestrator.model, 'unchosen orchestrator still receives a default');
  store.modelCatalog.fail('claude', 'auth_required');
  assert.equal(store.seatsInfo('ssh').catalogErrors.claude, undefined, 'this computer’s sign-in says nothing about the server’s');
});

// A trusted project whose routing file is written by hand, with the models the lists have named.
function handWritten(t, roles, models = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-hand-written-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const project = { id: 'p1', name: 'App', path: path.join(root, 'app') }, file = path.join(project.path, '.agentrix', 'routing.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, roles }));
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: GUIDE_FILE, getProjects: () => [project], getModels: () => models,
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }), report: assert.fail });
  t.after(() => store.close());
  const { review, digest } = store.seatsInfo('p1', null, true).routing;
  assert.equal(store.resolveRouting('p1', 'apply', digest).ok, true);
  return { store, project, file, review };
}

test('a settings file keeps the model whatever is written beside it, and a value that means nothing stops the role with a reason', t => {
  const model = 'gemini-4-neon', models = [{ model, efforts: ['low', 'high', 'xhigh'], fast: false }, { model: 'claude-sonnet-5-5', alias: 'sonnet', efforts: ['low', 'high'] }];
  const cases = [
    [{ model, effort: 'XHigh' }, 'xhigh'], [{ model, effort: ' xhigh ' }, 'xhigh'], [{ model: 'gemini-9-new', effort: 'hyper' }, 'hyper'],
    [{ model: 'gpt-6.2-sol', effort: 'high', fast: ' UltraFast' }, 'high'],
    [{ model, effort: 'hyper' }, 'hyper', /does not support effort "hyper"/], [{ model: 'sonnet', effort: 'ultra' }, 'ultra', /does not support effort "ultra"/],
    [{ model, effort: 'high', fast: 'yes' }, 'high', /"yes", which is no speed/], [{ model, effort: 'high', fast: null }, 'high', /"null", which is no speed/],
    ...[['???', '???'], ['very high', 'very high'], ['', '()'], [null, '(null)'], [5, '5'], ['a'.repeat(99), `(${'a'.repeat(30)})`]]
      .map(([effort, shown]) => [{ model, effort }, shown, /which is no thinking depth/]),
  ];
  for (const [seat, effort, reason] of cases) {
    const tag = JSON.stringify(seat), { store, project, review } = handWritten(t, { qa: { enabled: true, ...seat } }, models), info = store.seatsInfo('p1');
    assert.equal(info.routing.state, 'trusted', tag);
    assert.deepEqual([info.effective.qa.model, info.effective.qa.effort], [seat.model, effort], tag);
    const started = parseSeatMap(writeSeatMap(store.dispatchSeats('p1')));
    assert.equal(started.qa.model, seat.model, tag);
    assert.equal(store.launch(project).agentSeats.qa.unavailable, started.qa.unavailable, tag);
    const issues = info.issues.filter(issue => issue.slot === 'qa' && ['effort-unsupported', 'cli-refused'].includes(issue.code));
    if (!reason) { assert.deepEqual([review.stopped, started.qa.unavailable, issues], [[], undefined, []], tag); continue; }
    assert.match(started.qa.unavailable, reason, tag);
    const [{ role, field, value, model: offered }] = review.stopped, badSpeed = effort === 'high';
    assert.deepEqual([role, field, value, review.ignored], ['qa', badSpeed ? 'fast' : 'effort', badSpeed ? String(seat.fast) : effort, []], tag);
    assert.equal(offered, /does not support/.test(reason) ? seat.model : undefined, tag);
    assert.equal(issues.length, 1, tag);
    assert.match(cardHtml(renderDialog(info), 'qa'), /seats-state is-warn/, tag);
  }
});

test('a conductor whose depth means nothing never starts at another one', t => {
  const { store } = handWritten(t, { orchestrator: { model: 'gemini-4-neon', effort: '???', fast: 'yes' } }, [{ model: 'gemini-4-neon', efforts: ['high'] }]);
  assert.deepEqual(store.leadOptions('p1', 'agy'), { model: 'gemini-4-neon', effort: 'unreadable', fast: false });
  assert.equal(store.seatsInfo('p1').issues[0].effort, '???');
});

test('a save is refused only for a depth or speed it changes', t => {
  const list = [{ model: 'gemini-4-neon', efforts: ['low', 'high'], fast: false }], bad = { enabled: true, model: 'gemini-4-neon', effort: 'xhigh', fast: true };
  const { store, file } = handWritten(t, { qa: bad, designer: { ...bad, effort: '???', fast: 'yes' } }, list);
  const save = change => {
    const { config, routing } = store.seatsInfo('p1');
    return store.setRouting('project', 'p1', { ...config, roles: { ...config.roles, ...change } }, routing.digest);
  };
  assert.equal(save({ developer: { enabled: true } }).ok, true, 'an unrelated edit');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).roles.qa, bad);
  assert.equal(save({ qa: { ...bad, effort: 'medium' } }).code, 'invalid-effort');
  assert.equal(save({ qa: { ...bad, model: 'agy:gemini-4-neon', effort: 'high' } }).ok, true, 'the speed it leaves alone');
  assert.equal(save({ reviewer: bad }).code, 'invalid-effort', 'another role does not inherit the exception');
});
