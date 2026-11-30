const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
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
const software = ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer', 'qa'];
const game = ['orchestrator', 'game-designer', 'architect', 'gameplay', 'engine-tools', 'reviewer', 'game-qa'];
const retired = ['researcher', 'desktop', 'database', 'ai', 'docs', 'a11y'];
const seat = model => ({ model, effort: 'high' });
const role = (info, id) => info.roles.find(row => row.id === id);

function fixture(t) {
  const output = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(output, { recursive: true });
  const root = fs.mkdtempSync(path.join(output, 'role-lineup-'));
  const dataDir = path.join(root, 'profile'), project = { id: 'project', path: path.join(root, 'project') };
  fs.mkdirSync(project.path);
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
  return { open, project, file, settings: path.join(dataDir, 'routing-settings.json') };
}

function writeLegacy(file, config) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = JSON.stringify({ format: 'agentrix-routing', version: 1, ...config }, null, 2);
  fs.writeFileSync(file, bytes);
  return bytes;
}

test('the 18 factory roles have complete valid bilingual definitions', () => {
  const ids = [...new Set([...software, ...game, 'devops', 'security', 'frontend', 'backend', 'performance', 'tech-art', 'level-content'])];
  assert.deepEqual(Object.keys(factory).sort(), ids.sort());
  assert.deepEqual([...entry.seats, ...entry.library].sort(), ids);
  for (const id of ids) for (const lang of ['zh', 'en']) {
    assert.deepEqual(normalizeRoleDefinition(factory[id][lang], ids), { definition: factory[id][lang] }, id + '.' + lang);
  }
  assert.deepEqual(factory['game-qa'].en.tools, { write: 'none', commands: true });
  assert.deepEqual(factory.reviewer.en.tools, { write: 'none', commands: false });
});

test('new projects seed the selected seven seats and keep the preset on a save without a preset field', t => {
  for (const [preset, expected] of [[undefined, software], ['game', game]]) {
    const { open, project, file } = fixture(t), store = open();
    if (preset) assert.deepEqual(store.setRouting('template', null, { preset, roles: {} }, null), { ok: true });
    assert.equal(store.seedProjectRouting(project), true);
    const info = store.seatsInfo(project.id);
    assert.equal(info.routing.state, 'trusted');
    assert.equal(info.preset, preset ?? 'software');
    assert.deepEqual(info.seats, expected);
    for (const id of retired) assert.equal(role(info, id), undefined);
    for (const id of ['devops', 'security', 'tech-art', 'level-content']) assert.equal(role(info, id).enabled, false);
    assert.deepEqual(store.setRouting('project', project.id, { roles: { architect: seat('haiku') } }, info.routing.digest), { ok: true });
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(document.preset, preset);
    assert.equal(store.seatsInfo(project.id).effective.architect.model, 'haiku');
    assert.deepEqual(store.seatsInfo(project.id).seats, expected);
  }
  assert.throws(() => cleanConfig({ roles: {}, preset: 'other' }, entry, catalog), { code: 'invalid-preset' });
});

test('the game guide uses the selected team, provider defaults and game testing instructions', () => {
  const { roles, effective: map } = resolveTeam(entry, { preset: 'game', roles: {} }, defaults);
  const rendered = renderRoutingGuide(text, { roles, map, installed, catalog });
  const [, table, , library] = rendered.split(/<!-- \/?agentrix:(?:team|library) -->/);
  const tableIds = [...table.matchAll(/^\| ([a-z][a-z-]*) \|/gm)].map(match => match[1]);
  assert.deepEqual(tableIds, game);
  assert.match(table, /\| gameplay \| Gameplay Dev .*\| gpt-6\.2-sol /);
  assert.match(table, /\| game-qa \| Game QA .*\| sonnet /);
  assert.match(library, /\| qa \| QA Tester /);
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
  assert.equal(role(store.seatsInfo(project.id), 'devops').enabled, false);
  assert.equal(role(store.seatsInfo(project.id), 'security').enabled, true);
});

test('history keeps unconfigured DevOps and Security enabled without changing the trusted file', t => {
  const { project, file, open } = fixture(t);
  const unrelated = { ...project, id: 'other', path: path.join(path.dirname(project.path), 'other') };
  fs.mkdirSync(unrelated.path);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  for (const item of [project, unrelated]) {
    git(item.path, 'init', '--quiet');
    const common = git(item.path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    assert.equal(fs.realpathSync(common), fs.realpathSync(path.join(item.path, '.git')));
  }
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
