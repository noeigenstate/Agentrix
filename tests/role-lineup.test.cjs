const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { guideMetadata } = require('../electron/features/routing/guide-format.cjs');
const { renderRoutingGuide } = require('../electron/features/routing/guide-render.cjs');
const { cleanConfig, resolveTeam } = require('../electron/features/routing/team-roles.cjs');
const { roleIds, retiredRole } = require('../electron/features/routing/role-defaults.cjs');
const { normalizeRoleDefinition } = require('../electron/features/routing/role-definition.mjs');
const { readRouting } = require('../electron/features/routing/project-routing.cjs');
const modelSeats = require('../electron/features/routing/model-seats.cjs');
const factory = require('../electron/features/routing/role-defaults.json');

const guideFile = path.resolve(__dirname, '../resources/routing/model-routing.md');
const text = fs.readFileSync(guideFile, 'utf8');
const entry = guideMetadata(text, 'model-routing');
const installed = { claude: true, codex: true };
const catalog = modelSeats.catalog(installed, [{ model: 'gpt-6.2-sol' }]);
const defaults = modelSeats.defaultsFor(installed, catalog, roleIds(entry));
const defaultSeats = ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer', 'qa'];
const gameLibrary = ['game-designer', 'gameplay', 'engine-tools', 'game-qa', 'tech-art', 'level-content'];
const retired = ['researcher', 'desktop', 'database', 'ai', 'docs', 'a11y'];
const seat = model => ({ model, effort: 'high' });
const role = (info, id) => info.roles.find(row => row.id === id);

function fixture(t) {
  const output = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(output, { recursive: true });
  const root = fs.mkdtempSync(path.join(output, 'role-lineup-'));
  const dataDir = path.join(root, 'profile'), project = { id: 'project', path: path.join(root, 'project') };
  fs.mkdirSync(project.path);
  initMemoryTestGit(project.path);
  const agents = { claude: { installed: true }, codex: { installed: true } };
  const options = { dataDir, guideFile, getProjects: () => [project], getAgents: () => agents };
  const stores = [];
  const open = overrides => { const store = new RoutingStore({ ...options, ...overrides }); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) store.close();
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(output));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = path.join(project.path, '.agentrix', 'routing.json');
  fs.mkdirSync(path.dirname(file));
  return { open, project, file, settings: path.join(dataDir, 'routing-settings.json') };
}

function writeLegacy(file, config) {
  const bytes = JSON.stringify({ format: 'agentrix-routing', version: 1, ...config }, null, 2);
  fs.writeFileSync(file, bytes);
  return bytes;
}

test('the 18 factory roles have complete valid bilingual definitions', () => {
  const ids = [...defaultSeats, 'devops', 'security', 'frontend', 'backend', 'performance', ...gameLibrary];
  assert.equal(entry.gameSeats, undefined);
  assert.deepEqual(Object.keys(factory).sort(), ids.sort());
  assert.deepEqual([...entry.seats, ...entry.library].sort(), ids);
  for (const id of ids) for (const lang of ['zh', 'en']) {
    assert.deepEqual(normalizeRoleDefinition(factory[id][lang], ids), { definition: factory[id][lang] }, id + '.' + lang);
  }
  assert.deepEqual(factory['game-qa'].en.tools, { write: 'none', commands: true });
  for (const id of ['reviewer', 'architect', 'product', 'designer', 'game-designer']) {
    for (const language of ['en', 'zh']) {
      assert.deepEqual(factory[id][language].tools, { write: 'none', commands: ['reviewer', 'architect'].includes(id) });
    }
  }
});

test('new projects seed the default seven seats and ignore legacy preset fields', t => {
  const { open, project, file, settings } = fixture(t), store = open();
  assert.equal(store.seedProjectRouting(project), true);
  const info = store.seatsInfo(project.id);
  assert.equal(info.routing.state, 'trusted');
  assert.equal(Object.hasOwn(info, 'preset'), false);
  assert.equal(Object.hasOwn(info.config, 'preset'), false);
  assert.equal(Object.hasOwn(info.template, 'preset'), false);
  assert.deepEqual(info.seats, defaultSeats);
  for (const id of retired) assert.equal(role(info, id), undefined);
  for (const id of ['devops', 'security', ...gameLibrary]) {
    assert.equal(role(info, id).source, 'library');
    assert.equal(role(info, id).enabled, false);
  }
  assert.deepEqual(store.setRouting('project', project.id, { roles: { architect: seat('haiku'), gameplay: { enabled: true } } }, info.routing.digest), { ok: true });
  const document = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(document, 'preset'), false);
  assert.equal(store.seatsInfo(project.id).effective.architect.model, 'haiku');
  assert.equal(role(store.seatsInfo(project.id), 'gameplay').enabled, true);

  for (const legacyPreset of ['software', 'game', 'other']) {
    const cleaned = cleanConfig({ roles: {}, preset: legacyPreset }, entry, catalog);
    assert.deepEqual(cleaned, { config: { roles: {} }, ignored: [] });
    assert.equal(Object.hasOwn(cleaned.config, 'preset'), false);
  }

  // Legacy trusted files and stored templates carrying preset stay trusted, strip preset, and omit preset on save.
  const legacyFile = { preset: 'game', roles: { architect: seat('haiku'), devops: seat('sonnet') } };
  writeLegacy(file, legacyFile);
  const parsed = readRouting(project.path, entry, catalog, defaults);
  assert.equal(parsed.error, undefined);
  assert.deepEqual(parsed.ignored, []);
  assert.equal(Object.hasOwn(parsed.config, 'preset'), false);
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({
    routing: { template: { preset: 'game', roles: {} }, trust: { [project.id]: { digest: parsed.digest, config: legacyFile } } },
  }));
  const migrated = open(), loaded = migrated.seatsInfo(project.id);
  assert.equal(loaded.routing.state, 'trusted');
  assert.equal(Object.hasOwn(loaded, 'preset'), false);
  assert.equal(Object.hasOwn(loaded.template, 'preset'), false);
  assert.equal(Object.hasOwn(loaded.config, 'preset'), false);
  assert.deepEqual(loaded.seats, defaultSeats);
  assert.equal(role(loaded, 'devops').enabled, false);
  assert.deepEqual(migrated.setRouting('project', project.id, loaded.config, loaded.routing.digest), { ok: true });
  const resaved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(resaved, 'preset'), false);
  assert.deepEqual(resaved.roles.devops, { enabled: false, ...seat('sonnet') });
  assert.equal(role(open().seatsInfo(project.id), 'devops').enabled, false);
});

test('enabling game library roles renders their provider defaults and game testing instructions', () => {
  const { roles, effective: map } = resolveTeam(entry, { roles: {
    product: { enabled: false }, designer: { enabled: false }, developer: { enabled: false }, qa: { enabled: false },
    'game-designer': { enabled: true }, gameplay: { enabled: true }, 'engine-tools': { enabled: true }, 'game-qa': { enabled: true },
  } }, defaults);
  const rendered = renderRoutingGuide(text, { roles, map, installed, catalog });
  const [, table, , library] = rendered.split(/<!-- \/?agentrix:(?:team|library) -->/);
  const tableIds = [...table.matchAll(/^\| ([a-z][a-z-]*) \|/gm)].map(match => match[1]);
  assert.deepEqual(tableIds, ['orchestrator', 'architect', 'game-designer', 'gameplay', 'engine-tools', 'game-qa', 'reviewer']);
  assert.match(table, /\| gameplay \| Gameplay Dev .*\| gpt-6\.2-sol /);
  assert.match(table, /\| game-qa \| Game QA .*\| sonnet /);
  assert.doesNotMatch(table, /^\| qa \|/m);
  assert.doesNotMatch(library, /^\| game-qa \|/m);
  assert.match(rendered, /Use QA Tester for software and Game QA for games/);
  assert.match(rendered, /A worker does its own task and does not start another worker/);
});

test('retired seats survive explicit enablement and model changes while untouched retired seats leave the order on save', t => {
  const { project, file, open } = fixture(t);
  const bytes = writeLegacy(file, {
    roles: { researcher: {}, desktop: { enabled: true }, database: seat('haiku'), ai: { enabled: false } },
    order: ['researcher', 'ai', 'database', 'product'],
  });
  const store = open();
  const pending = store.seatsInfo(project.id);
  assert.deepEqual(store.resolveRouting(project.id, 'apply', pending.routing.digest), { ok: true });
  const info = store.seatsInfo(project.id);
  assert.deepEqual(role(info, 'desktop').deprecated, { replacement: 'backend' });
  assert.equal(role(info, 'desktop').name, retiredRole('desktop').name.zh);
  assert.deepEqual(role(info, 'desktop').definition.tools, retiredRole('desktop').definition.zh.tools);
  assert.equal(role(info, 'desktop').enabled, true);
  assert.deepEqual(info.effective.database, seat('haiku'));
  assert.equal(role(info, 'researcher'), undefined);
  assert.equal(role(info, 'ai'), undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(store.setRouting('project', project.id, info.config, info.routing.digest), { ok: true });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved, 'preset'), false);
  assert.deepEqual(saved.roles, { desktop: { enabled: true }, database: { enabled: true, ...seat('haiku') } });
  assert.ok(saved.order.includes('database'));
  assert.ok(!saved.order.some(id => id === 'researcher' || id === 'ai'));
});

test('legacy copy sources fill missing definitions and detach on save with their model and freshness intact', t => {
  const { project, file, open } = fixture(t);
  const bytes = writeLegacy(file, { roles: {
    'x-docs': { from: 'docs', name: 'Build Notes', duty: 'Explain builds', outputs: 'Build guide' },
    'x-research': { from: 'researcher', name: 'Lab Review' },
    'x-unnamed': { name: 'Design Notes', duty: 'Guide the design' },
    'x-long': { from: 'researcher', name: 'Long Duty', duty: 'Inspect the build. '.repeat(7).trim() },
  } });
  const store = open(), candidate = store.seatsInfo(project.id, null, true).routing.review;
  assert.deepEqual(store.resolveRouting(project.id, 'apply', candidate.digest), { ok: true });
  const info = store.seatsInfo(project.id);
  assert.equal(role(info, 'x-docs').definition.objective, 'Explain builds');
  assert.match(role(info, 'x-docs').definition.output, /Build guide/);
  assert.deepEqual(role(info, 'x-docs').definition.tools, retiredRole('docs').definition.zh.tools);
  assert.deepEqual(role(info, 'x-unnamed').definition.workflow, factory.architect.zh.workflow);
  assert.equal(info.effective['x-research'].model, 'sonnet');
  assert.ok(!info.seats.includes('docs'));
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.deepEqual(store.setRouting('project', project.id, info.config, info.routing.digest), { ok: true });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')), current = store.seatsInfo(project.id);
  assert.equal(saved.roles['x-docs'].from, undefined);
  assert.equal(saved.roles['x-research'].from, undefined);
  assert.equal(saved.roles['x-long'].from, undefined);
  assert.equal(role(current, 'x-long').definition.objective, role(info, 'x-long').definition.objective);
  assert.deepEqual(role(current, 'x-long').definition.workflow, role(info, 'x-long').definition.workflow);
  assert.deepEqual(current.effective, info.effective);
  assert.deepEqual(current.seats, info.seats);
});

test('stored relationships migrate all six retired IDs, deduplicate, and enforce the link limit', t => {
  const { project, file } = fixture(t);
  const definition = {
    ...factory.architect.zh, upstream: [...retired, 'backend', 'product', 'owner', 'reviewer', 'designer'],
    downstream: ['a11y', 'qa', 'docs', 'developer'],
  };
  const bytes = writeLegacy(file, { roles: { architect: { definition }, 'x-links': { name: 'Linked Role', definition } } });
  const { config, error } = readRouting(project.path, entry, catalog, defaults);
  assert.equal(error, undefined);
  for (const id of ['architect', 'x-links']) {
    assert.deepEqual(config.roles[id].definition.upstream, ['architect', 'backend', 'developer', 'qa', 'product', 'owner']);
    assert.deepEqual(config.roles[id].definition.downstream, ['qa', 'developer']);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});

test('library moves and retired definition migration keep trusted legacy files active across restart', t => {
  const { project, file, settings, open } = fixture(t);
  const config = { roles: { researcher: {}, devops: seat('haiku'), security: { enabled: true },
    'x-research': { name: 'Build Study', duty: 'Inspect builds' } } };
  const bytes = writeLegacy(file, config);
  const { digest } = readRouting(project.path, entry, catalog, defaults);
  const cached = structuredClone(config);
  cached.roles['x-research'].definition = { ...retiredRole('researcher').definition.zh, objective: 'Inspect builds' };
  fs.mkdirSync(path.dirname(settings));
  fs.writeFileSync(settings, JSON.stringify({ routing: { trust: { [project.id]: { digest, config: cached } }, local: { ssh: config } } }));
  const store = open();
  for (const current of [store, open()]) {
    const info = current.seatsInfo(project.id, null, true);
    assert.equal(info.routing.state, 'trusted');
    assert.equal(current.seedProjectRouting(project), false);
    assert.equal(info.effective.devops.model, 'haiku');
    assert.equal(role(info, 'security').enabled, true);
    assert.equal(role(info, 'researcher'), undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  const info = store.seatsInfo(project.id);
  const disabled = { ...info.config, roles: { ...info.config.roles, devops: seat('haiku') } };
  assert.deepEqual(store.setRouting('project', project.id, disabled, digest), { ok: true });
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(Object.hasOwn(saved, 'preset'), false);
  assert.deepEqual(saved.roles.devops, { enabled: false, ...seat('haiku') });
  assert.equal(role(store.seatsInfo(project.id), 'devops').enabled, false);
  assert.equal(role(store.seatsInfo(project.id), 'security').enabled, true);
});

test('history keeps unconfigured DevOps and Security enabled without changing the trusted file', t => {
  const { project, file, open } = fixture(t);
  const unrelated = { ...project, id: 'other', path: path.join(path.dirname(project.path), 'other') };
  fs.mkdirSync(unrelated.path);
  initMemoryTestGit(unrelated.path);
  const db = openMemoryDb(resolveDbPath(project.path, { create: true }).dbPath);
  assert.equal(db.available, true);
  try {
    const writer = createMemoryWriter(db);
    for (const id of ['devops', 'security', 'researcher']) {
      const { task_id } = writer.planTask({ title: 'Prior ' + id });
      assert.ok(writer.createRun({ task_id, seat: id, agent: 'claude', started_at: 20 }).run_id);
    }
  } finally { db.close(); }

  assert.equal(open().seedProjectRouting(project), true);
  const bytes = fs.readFileSync(file, 'utf8');
  const openWithHistory = () => open({ getUsedSeats: createRunFacts({}).readUsedSeats, getProjects: () => [project, unrelated] });
  const store = openWithHistory(), info = store.seatsInfo(project.id);
  assert.equal(info.routing.state, 'trusted');
  assert.deepEqual(info.config.roles, { devops: { enabled: true }, security: { enabled: true } });
  assert.ok(info.effective.devops && info.effective.security);
  assert.equal(role(info, 'researcher'), undefined);
  assert.equal(role(store.seatsInfo(unrelated.id), 'devops').enabled, false);
  assert.equal(role(store.seatsInfo(), 'security').enabled, false);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);

  // The dialog omits a library role it has disabled and keeps other enabled roles in the payload.
  const disabled = { roles: { security: { enabled: true } } };
  assert.deepEqual(store.setRouting('project', project.id, disabled, info.routing.digest), { ok: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).roles, { devops: { enabled: false }, security: { enabled: true } });
  const reopened = openWithHistory().seatsInfo(project.id);
  assert.equal(reopened.routing.state, 'trusted');
  assert.equal(role(reopened, 'devops').enabled, false);
  assert.equal(role(reopened, 'security').enabled, true);
});
