const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
const { expandV1Team, V1_DEFAULT_SEATS } = require('../electron/features/routing/team-roles.cjs');

const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function fixture(t, setup = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-routing-'));
  const dataDir = path.join(root, 'profile'), guideFile = path.join(__dirname, '../resources/routing/model-routing.md');
  const projects = [{ id: 'p1', name: 'First', path: path.join(root, 'first') },
    { id: 'p2', name: 'Second', path: path.join(root, 'second') }, { id: 'ssh', name: 'Remote', kind: 'ssh', path: '/srv/app' }];
  for (const project of projects.filter(p => p.kind !== 'ssh')) fs.mkdirSync(project.path);
  const changes = [], errors = [];
  const options = { dataDir, guideFile, getProjects: () => projects, getAgents: () => ({ claude: { installed: true }, codex: { installed: false } }),
    changed: () => { changes.push(true); }, report: error => errors.push(error) };
  setup({ root, dataDir, projects });
  const store = new RoutingStore(options);
  t.after(async () => {
    store.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { root, dataDir, projects, store, changes, errors, options };
}

const routing = (roles = {}) => ({ roles });
const routeFile = project => path.join(project.path, '.agentrix', 'routing.json');
const routeDocument = (roles, version = 2) => JSON.stringify({ format: 'agentrix-routing', version, ...routing(roles) });
const routeDocumentV1 = roles => routeDocument(roles, 1);
const seat = model => ({ model, effort: 'high' });

test('guides for two SSH sessions of the same CLI share the team but never borrow each other’s model', t => {
  const { store, projects: [, , project] } = fixture(t);
  const roles = { orchestrator: seat('opus'), developer: { enabled: true, ...seat('sonnet') } };
  assert.equal(store.setRouting('project', project.id, { conductor: true, roles }, null).ok, true);
  const render = model => {
    const spec = { agent: 'codex', model, effort: 'medium', fast: true, env: { ignored: 'private-session-value' } };
    const opened = store.launch(project, true, null, { agent: spec.agent, spec }).guide;
    assert.equal(opened.text, store.remoteGuide(project.id, spec.agent, spec).text);
    assert.ok(!opened.text.includes(spec.env.ignored));
    return opened.text.split('\n').find(line => line.includes('| this session |'));
  };
  assert.match(render('gpt-6.2-sol'), /Codex.*gpt-6\.2-sol · medium · fast/);
  assert.match(render('gpt-5.4'), /Codex.*gpt-5\.4 · medium · fast/);
  assert.match(render(null), /Codex.*CLI default/);
  assert.match(render('bad | row'), /Codex.*CLI default/);
});

test('SSH Codex routing uses the project catalog and keeps the requested speed through a cold launch', async t => {
  const { store, projects, options, changes } = fixture(t);
  const remote = projects[2], model = 'gpt-6.2-sol';
  store.observeModels('codex', [{ model, serviceTiers: ['fast'] }]);
  store.readRemoteModels = async (id, agent) => {
    assert.equal(id, remote.id);
    return { agy: [{ model: 'gemini-3.8-flash' }], codex: [{ model, serviceTiers: [{ id: 'ultrafast' }, { id: 'priority' }] }] }[agent];
  };
  const before = changes.length, info = await store.refreshSeats(remote.id);
  assert.ok(changes.length > before, 'the remote result wakes dialogs that already read the local refresh');
  assert.equal(info.catalog.find(row => row.model === model)?.ultrafast, true);
  assert.equal(info.installed.codex, true);
  assert.equal(store.seatsInfo('p1').catalog.find(row => row.model === model).ultrafast, undefined);
  for (const fast of [false, true, 'ultrafast']) {
    const choice = { ...seat(model), fast };
    assert.deepEqual(store.setRouting('project', remote.id, { conductor: true, roles: { orchestrator: choice, developer: { enabled: true, ...choice } } }, null), { ok: true });
    assert.equal(store.seatsInfo(remote.id).config.roles.developer.fast, fast);
    assert.deepEqual(store.leadOptions(remote.id, 'codex'), choice);
    assert.equal(store.launch(remote, true).agentSeats.developer.fast, fast);
  }
  const cold = new RoutingStore(options);
  t.after(() => cold.close());
  assert.equal(cold.leadOptions(remote.id, 'codex')?.fast, 'ultrafast');
  assert.equal(cold.dispatchSeats(remote.id).developer.fast, 'ultrafast');
  assert.match(cold.launch(remote, true).guide.text, /gpt-6\.2-sol · high · ultrafast/);
  const other = { ...remote, id: 'other-remote' };
  projects.push(other);
  assert.equal(store.setRouting('project', other.id, store.seatsInfo(remote.id).config, null).ok, true);
  assert.equal(store.leadOptions(other.id, 'codex').fast, 'ultrafast');
  assert.ok(!store.seatsInfo(other.id).issues.some(issue => issue.code === 'fast-unsupported'), 'an unread remote catalog cannot report a downgrade');
  store.readRemoteModels = async () => [{ model, serviceTiers: ['fast'] }];
  const fastOnly = await store.refreshSeats(other.id);
  assert.equal(fastOnly.catalog.find(row => row.model === model).ultrafast, undefined);
  assert.equal(fastOnly.issues.find(issue => issue.slot === 'developer' && issue.code === 'fast-unsupported')?.substitute, true);
  assert.equal(store.seatsInfo(remote.id).catalog.find(row => row.model === model).ultrafast, true);
  await store.refreshSeats(remote.id);
  assert.deepEqual(store.setRouting('project', remote.id, store.seatsInfo(remote.id).config, null), { ok: true });
  for (const started of [store.leadOptions(remote.id, 'codex'), store.dispatchSeats(remote.id).developer]) {
    assert.deepEqual([started.fast, started.lowered], [true, { fast: { from: 'ultrafast', to: true } }], 'a speed the server’s list has lost is lowered here too');
  }
  assert.equal(store.seatsInfo(remote.id).effective.developer.fast, 'ultrafast', 'the choice itself is kept');
});

test('SSH Antigravity uses only the server inventory and a refusal overrides a cached model until recovery', async t => {
  const { store, projects: [, , remote] } = fixture(t);
  const choice = seat('gemini-3.8-flash'), why = '远端没有找到 agy。';
  store.observeModels('agy', [{ model: 'gemini-local' }]);
  const models = { agy: () => [choice], codex: () => [seat('gpt-6.2-sol')] };
  store.readRemoteModels = async (_id, agent) => models[agent]();
  const info = await store.refreshSeats(remote.id);
  assert.deepEqual(info.catalog.filter(row => row.family === 'agy' && row.available).map(row => row.model), [choice.model]);
  assert.equal(store.seatsInfo('p1').installed.agy, false);
  assert.equal(store.setRouting('project', remote.id, routing({ orchestrator: choice }), null).ok, true);
  assert.equal(store.leadAgent(remote.id), 'agy');
  models.agy = () => { throw Object.assign(new Error(why), { code: 'agy_cli_required' }); };
  const blocked = await store.refreshSeats(remote.id);
  assert.deepEqual([blocked.leadAgent, blocked.installed.agy, blocked.remoteRefusals.agy], [null, false, why]);
  assert.deepEqual(store.leadOptions(remote.id, 'agy', { remote: true }), choice, 'the start itself says what is wrong');
  models.agy = () => [choice];
  assert.equal((await store.refreshSeats(remote.id)).leadAgent, 'agy');
});

test('an SSH project’s Claude seats follow its server’s check: a server without claude greys them with the server’s reason', async t => {
  const { store, projects } = fixture(t), remote = projects[2];
  assert.equal(store.setRouting('project', remote.id, routing({ orchestrator: seat('sonnet') }), null).ok, true);
  let answer = Object.assign(new Error('远端没有找到 claude。'), { code: 'claude_cli_required' });
  store.checkRemote = async (id, agent) => {
    assert.equal(id, remote.id);
    if (agent === 'claude' && answer) throw answer;
  };
  let info = await store.refreshSeats(remote.id);
  assert.deepEqual([info.installed.claude, info.leadAgent], [false, null]);
  assert.deepEqual(store.leadOptions(remote.id, 'claude'), seat('sonnet'));
  assert.deepEqual(info.remoteRefusals, { claude: '远端没有找到 claude。' });
  assert.deepEqual(store.seatsInfo('p1').remoteRefusals, {}, 'a local project keeps this computer’s installation');
  store.getAgents = () => ({});
  answer = null;
  info = await store.refreshSeats(remote.id);
  assert.deepEqual([info.installed.claude, info.leadAgent], [true, 'claude']);
  assert.deepEqual(info.remoteRefusals, {});
});

const CHOICES = {
  claude: { model: 'claude-sonnet-5-5', effort: 'max', fast: false },
  agy: { model: 'gemini-4-neon', effort: 'xhigh', fast: false },
  codex: { model: 'gpt-6.2-sol', effort: 'xhigh', fast: 'ultrafast' },
};
const seatOfSpec = ({ model, effort, fast }) => ({ model, effort, fast });
// The two ways a conversation starts, through the host's own code: a pane's first one and a new one in the same pane.
function startsOf(store, project, agent) {
  const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
  const { createNativeHost } = require('../electron/features/native-session/host.cjs');
  const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
  let next = 0;
  const deps = { app: { getPath: () => os.tmpdir() }, path, adapterOf, routing: store, sessions: new Map(), nativeSpecs: new Map(), findProject: () => project,
    store: { projects: [project], settings: {}, findTerminal: () => ({ project, record: {} }) }, randomUUID: () => `start-${++next}`,
    runtimeDir: os.tmpdir(), integrationDir: '/integration', writeBootstrap: () => null, createTerminalEnvironment: () => ({}), withoutAppImage: env => env,
    startupNote: () => '', handoffFile: () => '', writeSeatMap: () => '', report: assert.fail };
  Object.assign(deps, createHostInputs(deps));
  const spec = deps.nativeSpec(project.id, agent, false), first = seatOfSpec(spec);
  createNativeHost(deps).nativeRouterOptions(null, null, null).prepareConversation(spec)(false);
  return [first, seatOfSpec(spec)];
}

for (const [agent, choice] of Object.entries(CHOICES)) {
  test(`SSH ${agent}: a lost link changes neither the lead, its start nor the defaults, whenever the read fails`, async t => {
    const { store, projects: [, , remote], changes } = fixture(t);
    let failure = new Error('link down');
    store.readRemoteModels = async (_id, id) => { if (failure) throw failure; return [{ model: CHOICES[id].model }]; };
    store.checkRemote = async () => { if (failure) throw failure; };
    const facts = () => { const { leadAgent, leads, defaults } = store.seatsInfo(remote.id); return { leadAgent, leads, defaults }; };
    const fresh = facts();
    await store.refreshSeats(remote.id);
    assert.deepEqual(facts(), fresh, 'a project without a choice keeps its default lead');
    assert.equal(store.setRouting('project', remote.id, { conductor: true, roles: { orchestrator: choice } }, null).ok, true);
    for (const state of ['never read', 'read', 'lost after a read']) {
      const before = state === 'lost after a read' && facts();
      failure = state === 'read' ? null : new Error('link down');
      const info = await store.refreshSeats(remote.id);
      assert.equal(info.leadAgent, agent, state);
      assert.deepEqual(startsOf(store, remote, agent), [choice, choice], state);
      if (before) assert.deepEqual(facts(), before);
      if (failure) assert.equal(info.remoteRefusals[agent], 'link down', 'the window still says it');
    }
    // The server's own word that the program is missing holds through a lost link, until the server answers again.
    failure = Object.assign(new Error('missing'), { code: `${agent}_cli_required` });
    assert.equal((await store.refreshSeats(remote.id)).leadAgent, null);
    assert.deepEqual(startsOf(store, remote, agent), [choice, choice], 'missing');
    failure = new Error('link down');
    assert.equal((await store.refreshSeats(remote.id)).leadAgent, null);
    failure = Object.assign(new Error('signed out'), { code: 'rpc_rejected', category: 'auth' });
    assert.equal((await store.refreshSeats(remote.id)).leadAgent, agent, 'a program that asks for a sign-in is there');
    assert.ok(changes.length);
  });

  test(`local ${agent}: an old list read never blocks the lead or changes its start`, t => {
    const { store, projects: [project] } = fixture(t), other = Object.keys(CHOICES).find(id => id !== agent);
    const installed = Object.fromEntries(Object.keys(CHOICES).map(id => [id, { installed: true }]));
    store.getAgents = () => installed;
    store.observeModels(agent, [{ model: choice.model, efforts: [choice.effort], serviceTiers: ['fast', 'ultrafast'] }]);
    assert.equal(store.setRouting('project', project.id, { conductor: true, roles: { orchestrator: choice } }, null).ok, true);
    const { defaults, leads } = store.seatsInfo(project.id);
    for (const code of ['auth_required', 'cli_required', 'cli_outdated', 'probe_failed', 'no_models']) {
      store.modelCatalog.fail(agent, code);
      const info = store.seatsInfo(project.id);
      assert.deepEqual([info.leadAgent, info.leads, info.defaults], [agent, leads, defaults], code);
      assert.deepEqual(startsOf(store, project, agent), [choice, choice], code);
    }
    store.getAgents = () => ({ ...installed, [agent]: { installed: false } });
    assert.deepEqual([store.seatsInfo(project.id).leadAgent, store.leadOptions(project.id, other)?.model !== choice.model], [null, true]);
    assert.deepEqual(startsOf(store, project, agent), [choice, choice], 'missing: the start says so');
  });
}

test('Antigravity model IDs are canonical in routing.json and the generated team table, including the lead', t => {
  const { store, projects: [project] } = fixture(t);
  store.getAgents = () => ({ claude: { installed: true }, agy: { installed: true } });
  const roles = {
    orchestrator: seat('agy:gemini-4-neon'),
    architect: { enabled: true, ...seat('agy:gemini-4-neon') },
    reviewer: { enabled: true, ...seat('agy:claude-opus-5-5') },
  };
  assert.equal(store.setRouting('project', project.id, { conductor: true, roles }, null).ok, true);
  const expected = { ...roles, orchestrator: seat('gemini-4-neon'), architect: { enabled: true, ...seat('gemini-4-neon') } };
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')).roles, expected);
  assert.deepEqual(store.seatsInfo(project.id).config.roles, expected);
  assert.equal(store.seatsInfo(project.id).leadAgent, 'agy');
  assert.deepEqual(store.leadOptions(project.id, 'agy'), expected.orchestrator);
  const guide = store.launch(project, false, 'agy-routing', { agent: 'agy' }).guide.text;
  assert.match(guide, /^\| architect \|[^\n]*\| gemini-4-neon /m);
  assert.match(guide, /^\| reviewer \|[^\n]*\| agy:claude-opus-5-5 /m);
  assert.doesNotMatch(guide, /agy:gemini-4-neon/);
});

test('Ultracode saves and reloads as an opt-in, and appears in both lead seat tables and the routing guide summary', t => {
  const { store, projects } = fixture(t), [project] = projects;
  const orchestrator = { ...seat('opus'), ultracode: true };
  const saved = { conductor: true, roles: { orchestrator } };
  assert.equal(store.setRouting('project', project.id, saved, null).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')).roles, saved.roles);
  const info = store.seatsInfo(project.id);
  assert.deepEqual(info.config, saved);
  assert.deepEqual(info.effective.orchestrator, orchestrator);
  assert.match(store.seatTable(project.id), /\(orchestrator\): opus · high · ultracode$/);
  const skill = store.launch(project, false, 'ultracode', { agent: 'claude' }).guide.text;
  assert.match(skill, /^summary: .*opus · high · ultracode/m);
  assert.match(skill, /^\| orchestrator \|.*\| opus · high · ultracode \|/m);
  assert.equal((skill.match(/ · ultracode/g) ?? []).length, 2);
  assert.equal(store.setRouting('project', project.id, {
    ...saved, roles: { orchestrator: { ...orchestrator, ultracode: false } },
  }, info.routing.digest).ok, true);
  assert.doesNotMatch(fs.readFileSync(routeFile(project), 'utf8'), /ultracode/);
  assert.deepEqual(store.seatsInfo(project.id).effective.orchestrator, seat('opus'));
  assert.doesNotMatch(store.seatTable(project.id), /ultracode/);
});

test('a saved card order reaches routing.json, the role list, the seat table and the guide, and compacts on save', t => {
  const { store, projects: [project] } = fixture(t);
  const team = info => info.roles.filter(role => role.enabled && role.kind !== 'lead').map(role => role.id);
  const roles = Object.fromEntries(V1_DEFAULT_SEATS.map(id => [id, { enabled: true }]));
  const shipped = [...V1_DEFAULT_SEATS], [first, second, third, ...rest] = shipped;
  // An id that names no role and a disabled library role are dropped; unlisted roles follow in shipped order.
  assert.equal(store.setRouting('project', project.id, { conductor: true, roles, order: [third, first, 'nope', 'frontend'] }, null).ok, true);
  const order = [third, first, second, ...rest];
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')).order, order);
  const info = store.seatsInfo(project.id);
  assert.deepEqual([info.roles[0].id, ...team(info)], ['orchestrator', ...order]);
  assert.deepEqual(info.config.order, order);
  assert.deepEqual(info.shippedOrder.filter(id => id === 'orchestrator' || shipped.includes(id)), ['orchestrator', ...shipped]);
  assert.deepEqual([...store.seatTable(project.id).matchAll(/\(([a-z-]+)\):/g)].map(match => match[1]), ['orchestrator', ...order]);
  const guide = store.launch(project, false, 'order', { agent: 'claude' }).guide.text;
  const rows = [...guide.matchAll(/^\| ([a-z][a-z0-9-]*) \|/gm)].map(match => match[1]).filter(id => id === 'orchestrator' || order.includes(id));
  assert.deepEqual(rows, ['orchestrator', ...order]);
  // The shipped order is the default and leaves no field; a malformed order is refused.
  assert.equal(store.setRouting('project', project.id, { conductor: true, roles, order: shipped }, info.routing.digest).ok, true);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')), 'order'), false);
  const digest = store.seatsInfo(project.id).routing.digest;
  for (const bad of ['qa', [first, first], ['Bad Id']]) assert.equal(store.setRouting('project', project.id, { roles, order: bad }, digest).ok, false);
});

test('a project without a routing file inherits the template on first scan without creating a file', t => {
  const { store, projects } = fixture(t), [project] = projects;
  projects.splice(1);
  const roles = { architect: { enabled: true, ...seat('haiku') } };
  assert.deepEqual(store.setRouting('template', null, routing(roles), null), { ok: true });
  let publications = 0;
  store.changed = () => { publications++; };
  store.syncWatchers();
  assert.equal(fs.existsSync(routeFile(project)), false);
  const { routing: source, effective } = store.seatsInfo(project.id, null, true);
  assert.deepEqual([source.state, source.layer, source.review, source.actions], ['absent', 'template', undefined, []]);
  assert.equal(effective.architect.model, 'haiku');
  assert.equal(Object.hasOwn(source, 'templateProjects'), false);
  assert.equal(publications, 0);
  assert.ok(store.routingWatchers.get(project.path));
});

test('a launch before the first scan uses the template without creating a routing file', t => {
  const { store, projects } = fixture(t), [project] = projects;
  assert.deepEqual(store.setRouting('template', null, { ...routing({ architect: { enabled: true, ...seat('haiku') } }), conductor: true }, null), { ok: true });
  let publications = 0;
  store.changed = () => { publications++; };
  const launch = store.launch(project, false, 'first', { agent: 'claude', started: true });
  assert.equal(publications, 0);
  assert.equal(store.routingWatchers.size, 0);
  assert.equal(fs.existsSync(routeFile(project)), false);
  assert.equal(store.seatsInfo(project.id).routing.layer, 'template');
  assert.deepEqual(store.sessionRoles(project.id, 'first'), launch.roles);
  assert.match(launch.guide.text, /^\| architect \|.*\| haiku · high \|/m);
});

test('delivery does not seed a worker worktree outside the registered project roots', t => {
  const { root, store, projects } = fixture(t);
  const worktree = { ...projects[0], path: path.join(root, 'worker') };
  fs.mkdirSync(worktree.path);
  store.launch(worktree, false, 'worker', { agent: 'claude', started: true });
  assert.equal(fs.existsSync(routeFile(worktree)), false);
  assert.equal(fs.existsSync(routeFile(projects[0])), false);
});

test('an existing untrusted routing file is never overwritten and stays pending', t => {
  const { store, projects } = fixture(t), [project] = projects, file = routeFile(project);
  const original = ' ' + routeDocument({ architect: { enabled: true, ...seat('haiku') } }) + '\n';
  put(file, original);
  store.syncWatchers();
  store.launch(project);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const { routing: source, effective, seats } = store.seatsInfo(project.id, null, true);
  assert.deepEqual([source.state, source.layer, seats], ['pending', 'template', ['orchestrator']]);
  assert.equal(effective.architect, undefined);
  assert.equal(source.review.config.roles.architect.model, 'haiku');
});

test('a re-added project trusts its matching saved file without rewriting it', t => {
  const { store, projects } = fixture(t), [project] = projects, file = routeFile(project);
  const roles = { architect: { enabled: true, ...seat('haiku') }, 'x-history': { from: 'architect', name: 'Historian', duty: 'Review project history' } };
  assert.equal(store.setRouting('project', project.id, routing(roles), null).ok, true);
  const original = fs.readFileSync(file), initial = store.seatsInfo(project.id);
  assert.equal(initial.routing.state, 'trusted');

  projects.shift();
  store.syncWatchers();
  const stored = () => JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
  assert.equal(Object.hasOwn(stored().trust, project.id), false);
  const readded = { ...project, id: 'readded' };
  projects.push(readded);
  store.syncWatchers();

  assert.deepEqual(fs.readFileSync(file), original);
  const { routing: source, config } = store.seatsInfo(readded.id, null, true);
  assert.deepEqual([source.state, source.layer, source.review, source.actions], ['trusted', 'file', undefined, []]);
  const { digest, config: accepted } = stored().trust[readded.id];
  assert.equal(digest, initial.routing.digest);
  assert.deepEqual(accepted, config);
  assert.deepEqual(config, initial.config);
});

test('SSH projects get no routing file', t => {
  const { root, store, projects } = fixture(t), remote = projects[2];
  remote.path = path.join(root, 'remote');
  fs.mkdirSync(remote.path);
  store.syncWatchers();
  store.launch(remote, true);
  assert.equal(fs.existsSync(routeFile(remote)), false);
  assert.equal(store.seatsInfo(remote.id).routing.layer, 'template');
  assert.deepEqual(store.setRouting('project', remote.id, routing({ architect: { enabled: true, ...seat('haiku') } }), null), { ok: true });
  store.launch(remote, true);
  assert.equal(store.seatsInfo(remote.id).routing.layer, 'local');
  assert.equal(fs.existsSync(routeFile(remote)), false);
});

test('an unwritable or linked folder falls back to the template without throwing', t => {
  const { root, store, projects, errors } = fixture(t), [blocked, linked] = projects;
  const missing = { id: 'missing', path: path.join(root, 'missing') };
  projects.push(missing);
  const target = path.join(root, 'link-target');
  fs.mkdirSync(target);
  put(path.dirname(routeFile(blocked)), 'keep this file');
  fs.symlinkSync(target, path.dirname(routeFile(linked)), process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(store.setRouting('template', null, routing({ architect: { enabled: true, ...seat('haiku') } }), null), { ok: true });
  const write = t.mock.method(store, 'writeProjectRouting');
  store.syncWatchers();
  store.syncWatchers();
  for (const [project, state, error] of [[blocked, 'invalid', 'not-file'], [linked, 'invalid', 'link'], [missing, 'absent', undefined]]) {
    store.launch(project);
    assert.equal(fs.existsSync(routeFile(project)), false);
    const { routing: source, effective } = store.seatsInfo(project.id);
    assert.deepEqual([source.state, source.error?.code, source.layer, effective.architect.model], [state, error, 'template', 'haiku']);
  }
  assert.equal(write.mock.callCount(), 0);
  assert.equal(fs.readFileSync(path.dirname(routeFile(blocked)), 'utf8'), 'keep this file');
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(fs.existsSync(missing.path), false);
  assert.deepEqual(errors, []);
});

test('changing the template leaves a saved project file alone while unsaved projects inherit it', t => {
  const { root, store, projects } = fixture(t), [project] = projects;
  assert.equal(store.setRouting('project', project.id, routing({ architect: { enabled: true, ...seat('haiku') } }), null).ok, true);
  const original = fs.readFileSync(routeFile(project)), { effective } = store.seatsInfo(project.id);
  assert.deepEqual(store.setRouting('template', null, routing({ designer: { enabled: true, ...seat('opus') } }), null), { ok: true });
  const added = { id: 'added', path: path.join(root, 'added') };
  fs.mkdirSync(added.path);
  projects.push(added);
  store.syncWatchers();
  assert.deepEqual(fs.readFileSync(routeFile(project)), original);
  assert.deepEqual(store.seatsInfo(project.id).effective, effective);
  assert.equal(fs.existsSync(routeFile(added)), false);
  assert.equal(store.seatsInfo(added.id).effective.designer.model, 'opus');
});

test('a deleted routing file is not recreated', t => {
  const { store, projects, options } = fixture(t), [project] = projects;
  assert.equal(store.setRouting('project', project.id, routing({ architect: { enabled: true } }), null).ok, true);
  store.syncWatchers();
  fs.unlinkSync(routeFile(project));
  store.syncWatchers();
  store.launch(project);
  assert.equal(fs.existsSync(routeFile(project)), false);
  assert.equal(store.seatsInfo(project.id).routing.notice, 'file-deleted');
  store.close();
  const reopened = new RoutingStore(options);
  t.after(() => reopened.close());
  reopened.syncWatchers();
  assert.ok(reopened.routingSeedTried.has(project.id));
  reopened.launch(project);
  assert.equal(fs.existsSync(routeFile(project)), false);
  assert.equal(reopened.seatsInfo(project.id).routing.notice, 'file-deleted');
});

test('a migrated local layer stays active without auto-creating a file and clears on owner save', t => {
  const id = 'builtin:model-routing';
  const template = routing({ architect: seat('haiku') }), local = routing({ architect: seat('sonnet') });
  const { store, projects } = fixture(t, ({ dataDir }) => {
    put(path.join(dataDir, 'skills.json'), JSON.stringify({ [id]: { routing: { template, local: { p1: local }, trust: {} } } }));
  });
  const [project] = projects;
  assert.equal(store.seatsInfo('p1').routing.layer, 'local');
  assert.equal(store.seatsInfo('p1').effective.architect.model, 'sonnet');
  store.syncWatchers();
  assert.equal(fs.existsSync(routeFile(project)), false);
  assert.equal(store.setRouting('project', project.id, store.seatsInfo('p1').config, null).ok, true);
  const { routing: source, effective } = store.seatsInfo(project.id);
  assert.deepEqual([source.layer, source.state, effective.architect.model], ['file', 'trusted', 'sonnet']);
  const saved = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
  assert.deepEqual(saved.local, {});
  assert.equal(saved.trust[project.id].digest, source.digest);
});

test('routing saves validate atomically and project files are independent of the template', async t => {
  const f = fixture(t), { store, projects } = f;
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  for (const [roles, code] of [
    [{ unknown: seat('opus') }, 'invalid-role'], [{ developer: seat('bad;id') }, 'invalid-model'],
    [{ developer: { model: 'gpt-6.1-sol', effort: '???' } }, 'invalid-effort'],
    [{ designer: { ...seat('sonnet'), fast: 'turbo' } }, 'fast-not-allowed'],
    [{ orchestrator: { enabled: false } }, 'lead-locked'],
  ]) {
    const result = store.setRouting('template', null, routing(roles), null);
    assert.equal(result.ok, false); assert.equal(result.code, code); assert.deepEqual(store.seatsInfo().template, routing());
  }
  assert.deepEqual(store.setRouting('template', null, routing({ architect: { enabled: true, ...seat('haiku') } }), null), { ok: true });
  assert.equal(store.setRouting('project', 'p1', routing({ designer: { enabled: true, ...seat('opus') } }), null).ok, true);
  assert.equal(store.seatsInfo('p1').effective.architect, undefined);
  assert.equal(store.seatsInfo('p1').effective.designer.model, 'opus');
  assert.equal(store.seatsInfo('p2').effective.architect.model, 'haiku');
  const raw = fs.readFileSync(routeFile(projects[0]), 'utf8'), info = store.seatsInfo('p1');
  assert.deepEqual(JSON.parse(raw), JSON.parse(routeDocument({ designer: { enabled: true, ...seat('opus') } })));
  assert.ok(f.changes.length > 0);
  assert.equal(store.setRouting('project', 'p1', routing(), info.routing.digest).ok, true);
  assert.deepEqual(store.seatsInfo('p1').config, routing());
  assert.deepEqual(f.errors, []);
});

test('removed projects lose local and trust records without deleting the project file', t => {
  const { store, projects } = fixture(t), [project, second, ssh] = projects;
  assert.equal(store.setRouting('project', project.id, routing({ architect: { enabled: true, ...seat('opus') } }), null).ok, true);
  assert.equal(store.setRouting('project', second.id, routing({ reviewer: { enabled: true } }), null).ok, true);
  assert.deepEqual(store.setRouting('project', ssh.id, routing({ designer: { enabled: true, ...seat('opus') } }), null), { ok: true });
  projects.splice(2, 1); projects.shift();
  store.syncWatchers();
  const { local, trust } = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
  assert.deepEqual(local, {}); assert.deepEqual(Object.keys(trust), ['p2']);
  assert.equal(fs.existsSync(routeFile(project)), true);
});

test('template and legacy layers are independent and SSH saves remain local', t => {
  const id = 'builtin:model-routing', team = { version: 2, global: { architect: seat('haiku') }, projects: { ssh: { designer: seat('opus') } } };
  const operations = { version: 1, global: { lookup: seat('opus') }, projects: { ssh: { background: { model: 'sonnet' } } } };
  const { store, projects } = fixture(t, ({ dataDir }) => put(path.join(dataDir, 'skills.json'), JSON.stringify({ [id]: { team, operations } })));
  const stored = () => JSON.parse(fs.readFileSync(store.optionsFile, 'utf8'));
  assert.equal(typeof stored().routing.v2?.template, 'string');
  assert.equal(typeof stored().routing.v2?.local?.ssh, 'string');
  assert.deepEqual(stored().routing.template, expandV1Team(routing(team.global)));
  assert.deepEqual(stored().routing.local.ssh, expandV1Team(routing({ ...team.global, ...team.projects.ssh })));
  assert.equal(stored().team, undefined); assert.equal(stored().operations, undefined);
  assert.ok(projects.slice(0, 2).every(project => !fs.existsSync(routeFile(project))));
  assert.deepEqual(store.setRouting('template', null, routing(), null), { ok: true });
  assert.equal(store.seatsInfo('ssh').effective.architect.model, 'haiku');
  assert.deepEqual(store.setRouting('project', 'ssh', routing({ designer: { enabled: true, ...seat('opus') } }), null), { ok: true });
  assert.equal(store.seatsInfo('ssh').routing.path, null);
  assert.equal(store.seatsInfo('ssh').routing.layer, 'local');
  assert.deepEqual(stored().routing.local.ssh, routing({ designer: { enabled: true, ...seat('opus') } }));
});

test('an unchanged beta routing file keeps its trust across migration and restart', t => {
  const id = 'builtin:model-routing', config = routing({ qa: { enabled: false } });
  const expanded = expandV1Team(config);
  const legacy = { ...config, operations: { lookup: { model: 'opus' } } };
  const digest = '0f2bb5f8e7cfed3a80ae4b5f27043ec218637076b9cb5ede2aa22a2719d7f782';
  const { store, projects, options, dataDir } = fixture(t, ({ dataDir, projects: [project] }) => {
    put(routeFile(project), JSON.stringify({ format: 'agentrix-routing', version: 1, ...legacy }));
    put(path.join(dataDir, 'skills.json'), JSON.stringify({
      [id]: { operations: { version: 1 }, routing: {
        template: legacy, local: { ssh: legacy }, trust: { [project.id]: { digest, config: legacy, at: 7 } },
      } },
    }));
  });
  const [project] = projects;
  const oldFile = path.join(dataDir, 'skills.json');
  const original = fs.readFileSync(oldFile, 'utf8');
  assert.ok(original.includes('"operations"'));
  assert.ok(fs.readFileSync(routeFile(project), 'utf8').includes('"operations"'));
  const verify = current => {
    const { routing, config: active, seats } = current.seatsInfo(project.id, null, true);
    assert.deepEqual([routing.state, routing.digest, active], ['trusted', digest, expanded]);
    assert.deepEqual(seats, ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer']);
    const saved = JSON.parse(fs.readFileSync(current.optionsFile, 'utf8'));
    assert.equal(Object.hasOwn(saved, 'operations'), false);
    assert.deepEqual(saved.routing.template, expanded);
    assert.deepEqual(saved.routing.local, { ssh: expanded });
    assert.deepEqual(saved.routing.trust, { [project.id]: { digest, config, at: 7 } });
    assert.equal(typeof saved.routing.v2?.template, 'string');
    assert.equal(typeof saved.routing.v2?.local?.ssh, 'string');
    assert.equal(saved.routing.v2?.trust, undefined);
  };
  verify(store);
  const reopened = new RoutingStore(options);
  t.after(() => reopened.close());
  verify(reopened);
  assert.equal(fs.readFileSync(oldFile, 'utf8'), original);
  put(oldFile, '{}');
  const afterOldFileChanges = new RoutingStore(options);
  t.after(() => afterOldFileChanges.close());
  verify(afterOldFileChanges);
  const externallyEdited = { ...legacy, operations: { lookup: { model: 'sonnet' } } };
  put(routeFile(project), JSON.stringify({ format: 'agentrix-routing', version: 1, ...externallyEdited }));
  const changed = reopened.seatsInfo(project.id, null, true);
  assert.equal(changed.routing.state, 'pending');
  assert.deepEqual(changed.config, expanded);
  assert.deepEqual(changed.routing.review.changes, []);
  assert.equal(reopened.setRouting('project', project.id, expanded, changed.routing.digest).ok, true);
  const compacted = { roles: Object.fromEntries(['product', 'architect', 'designer', 'developer', 'reviewer'].map(role => [role, { enabled: true }])) };
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')), { format: 'agentrix-routing', version: 2, ...compacted });
});

test('a corrupt routing settings file is backed up without importing from the old library again', t => {
  const { dataDir, store, errors } = fixture(t, ({ dataDir }) => {
    put(path.join(dataDir, 'routing-settings.json'), '{invalid');
    put(path.join(dataDir, 'skills.json'), JSON.stringify({ 'builtin:model-routing': { routing: { template: { conductor: true, roles: {} } } } }));
  });
  const backup = fs.readdirSync(dataDir).find(file => /^routing-settings\.json\.corrupt-.*\.bak$/.test(file));
  assert.ok(backup);
  assert.equal(fs.readFileSync(path.join(dataDir, backup), 'utf8'), '{invalid');
  assert.equal(store.seatsInfo().conductor, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Skipping routing JSON/);
});

test('malformed project maps do not block startup or erase the saved template', t => {
  for (const field of ['local', 'trust']) {
    const { store } = fixture(t, ({ dataDir }) => put(path.join(dataDir, 'routing-settings.json'),
      JSON.stringify({ routing: { template: routing({ orchestrator: seat('haiku') }), [field]: 'damaged' } })));
    store.syncWatchers();
    assert.equal(store.seatsInfo('p1').effective.orchestrator.model, 'haiku');
  }
});

test('saving a local project ignores damaged project maps and keeps other grants', t => {
  const { store } = fixture(t, ({ dataDir }) => put(path.join(dataDir, 'routing-settings.json'),
    JSON.stringify({ routing: { local: 'damaged', trust: 'damaged' } })));
  const saved = () => JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
  store.setRouting('project', 'p1', routing(), null);
  const { local, trust } = saved();
  assert.deepEqual([local, Object.keys(trust)], [{}, ['p1']]);
  store.setRouting('project', 'p2', routing(), null);
  assert.deepEqual(saved().trust.p1, trust.p1);
});

test('saving SSH settings and keeping a pending file never spread damaged maps or grant trust', t => {
  for (const trust of ['damaged', { p1: 'damaged' }]) {
    const { store, projects } = fixture(t, ({ dataDir }) => put(path.join(dataDir, 'routing-settings.json'),
      JSON.stringify({ routing: { local: ['damaged'], trust } })));
    store.now = () => 7;
    put(routeFile(projects[0]), routeDocument({ orchestrator: seat('haiku') }));
    const { state, digest } = store.seatsInfo('p1').routing;
    assert.equal(state, 'pending');
    store.setRouting('project', 'ssh', routing(), null);
    store.resolveRouting('p1', 'keep', digest);
    const saved = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
    assert.deepEqual([saved.local, saved.trust], [{ ssh: routing() }, { p1: { rejected: digest, at: 7 } }]);
  }
});

test('the lead’s changes stay listed with the project’s trust, and one whose role the owner edits is marked for good', t => {
  const { store, projects } = fixture(t), qa = { enabled: true }, by = (id, seat) => ({ by: { id, seat } });
  const digest = () => store.seatsInfo('p1').routing.digest, save = (roles, options) => store.setRouting('project', 'p1', routing(roles), digest(), options);
  const listed = () => JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing.trust.p1?.changes;
  assert.equal(save({ qa }, by('a', 'qa')).ok, true);
  save({ qa, developer: seat('opus') }, by('b', 'developer'));
  save({ qa, developer: seat('opus'), architect: qa });
  assert.deepEqual(listed(), [{ id: 'a', seat: 'qa' }, { id: 'b', seat: 'developer' }], 'an owner’s save of another role');
  put(routeFile(projects[0]), routeDocument({ qa, developer: seat('sonnet') }));
  store.resolveRouting('p1', 'keep', digest());
  assert.equal(listed().length, 2);
  put(routeFile(projects[0]), routeDocument({ qa, developer: seat('haiku') }));
  assert.equal(store.resolveRouting('p1', 'apply', digest()).ok, true);
  save({ qa, developer: seat('opus') });
  assert.deepEqual(listed(), [{ id: 'a', seat: 'qa' }, { id: 'b', seat: 'developer', edited: true }], 'an accepted file, then back to the same');
  for (let index = 0; index < 201; index++) save({ qa, developer: seat(index % 2 ? 'opus' : 'haiku') }, by(`n${index}`, 'developer'));
  assert.deepEqual([listed().length, listed()[0].id, listed().at(-1).id], [200, 'n1', 'n200']);
  fs.rmSync(routeFile(projects[0]));
  save({ qa });
  assert.equal(listed(), undefined, 'the owner deleted the file: its changes went with it');
});

test('taking back the trust of a file that never came to be leaves every other project’s records', t => {
  const { store, projects } = fixture(t), read = () => JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
  for (const { id } of projects.filter(project => project.kind !== 'ssh').slice(1)) store.setRouting('project', id, routing({ qa: { enabled: true } }), null);
  const before = read();
  assert.equal(store.setRouting('project', 'p1', routing(), null, { by: { id: 'a', seat: 'qa' } }).ok, true);
  assert.equal(Object.keys(read().trustByPath).length, Object.keys(before.trustByPath).length + 1);
  fs.rmSync(routeFile(projects[0]));
  assert.equal(store.dropUnwrittenTrust(store.routingContext(projects[0]), projects[0]).ok, true);
  assert.deepEqual([read().trust, read().trustByPath, read().v2], [before.trust, before.trustByPath, before.v2]);
});

test('a null default model history can be refreshed without inventing seat moves', async t => {
  const { store } = fixture(t, ({ dataDir }) => put(path.join(dataDir, 'routing-settings.json'), '{"seatDefaultModels":null}'));
  const info = await store.refreshSeats('p1');
  assert.equal(store.options.seatDefaultModels.orchestrator, info.defaults.orchestrator.model);
  assert.equal((await store.refreshSeats('p1')).defaultsMoved, undefined);
});

for (const [name, code] of [['routing-settings.json', 'EBUSY'], ['skills.json', 'EPERM']]) {
  test(`a transient ${code} reading ${name} preserves routing settings for the next start`, t => {
    const { dataDir, store, errors, options, projects } = fixture(t), [project, unseeded] = projects;
    const template = { conductor: true, roles: { architect: seat('haiku') } };
    const config = { conductor: true, roles: { architect: seat('sonnet') } };
    assert.deepEqual(store.setRouting('template', null, template, null), { ok: true });
    assert.equal(store.setRouting('project', project.id, config, null).ok, true);
    const settings = store.optionsFile, saved = fs.readFileSync(settings, 'utf8');
    const trust = JSON.parse(saved).routing.trust;
    store.close();
    const source = path.join(dataDir, name);
    if (name === 'skills.json') {
      put(source, JSON.stringify({ 'builtin:model-routing': JSON.parse(saved) }));
      fs.rmSync(settings);
    }
    const original = fs.readFileSync(source, 'utf8'), resolved = fs.realpathSync.native(source);
    const readFile = fs.readFileSync;
    const read = t.mock.method(fs, 'readFileSync', (file, ...args) => {
      if (typeof file === 'string' && path.basename(file) === name && fs.realpathSync.native(file) === resolved) {
        throw Object.assign(new Error(`${code}: temporary read failure`), { code });
      }
      return readFile(file, ...args);
    });
    const blocked = new RoutingStore(options);
    t.after(() => blocked.close());
    read.mock.restore();
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, new RegExp(code));
    blocked.syncWatchers();
    assert.equal(blocked.setRouting('template', null, routing(), null).code, 'file-unwritable');
    assert.equal(fs.existsSync(settings), name === 'routing-settings.json');
    assert.equal(fs.readFileSync(source, 'utf8'), original);
    assert.equal(fs.existsSync(routeFile(unseeded)), false);
    blocked.close();
    const reopened = new RoutingStore(options);
    t.after(() => reopened.close());
    assert.deepEqual(reopened.seatsInfo().template, template);
    assert.equal(reopened.seatsInfo(project.id).routing.state, 'trusted');
    assert.deepEqual(reopened.seatsInfo(project.id).config, config);
    assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')).routing.trust, trust);
  });
}

test('pending routing retains accepted settings and freezes launched roles through edits', t => {
  const { store, projects } = fixture(t), project = projects[0], id = project.id;
  const config = routing({ qa: { enabled: false }, 'x-mobile': { from: 'frontend', name: 'Mobile One', duty: 'Build the app' } });
  assert.equal(store.setRouting('project', id, config, null).ok, true);
  const trusted = store.seatsInfo(id).routing.digest, file = routeFile(project);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/\n/g, '\r\n'));
  assert.equal(store.seatsInfo(id).routing.digest, trusted);
  store.launch(project, false, 'one', { agent: 'claude', started: true });
  const changed = { 'x-mobile': { from: 'frontend', name: 'Mobile Two', duty: 'Review the app', fresh: true } };
  fs.writeFileSync(file, routeDocument(changed));
  const pending = store.seatsInfo(id, null, true);
  assert.equal(pending.routing.state, 'pending'); assert.equal(pending.routing.layer, 'accepted');
  assert.equal(pending.config.roles['x-mobile'].name, 'Mobile One');
  assert.equal(pending.routing.review.config.roles['x-mobile'].duty, 'Review the app');
  assert.equal(store.resolveRouting(id, 'apply', trusted).code, 'file-changed');
  assert.deepEqual(store.resolveRouting(id, 'keep', pending.routing.digest), { ok: true });
  assert.equal(store.seatsInfo(id).routing.state, 'rejected');
  assert.deepEqual(store.resolveRouting(id, 'apply', pending.routing.digest), { ok: true });
  store.launch(project, false, 'two', { agent: 'claude', started: true });
  assert.equal(store.sessionRoles(id, 'one').find(role => role.id === 'x-mobile').name, 'Mobile One');
  assert.equal(store.sessionRoles(id, 'one').find(role => role.id === 'x-mobile').fresh, false);
  assert.equal(store.sessionRoles(id, 'one').find(role => role.id === 'qa').enabled, false);
  assert.equal(store.sessionRoles(id, 'two').find(role => role.id === 'x-mobile').name, 'Mobile Two');
  assert.equal(store.sessionRoles(id, 'two').find(role => role.id === 'x-mobile').fresh, true);
  fs.rmSync(file);
  assert.equal(store.seatsInfo(id).routing.notice, 'file-deleted');
  assert.equal(store.seatsInfo(id).routing.layer, 'template');
});

test('a trusted file that turned a checker off stays trusted without a review, and the next save drops the key', t => {
  const { store, projects, options } = fixture(t), project = projects[0], file = routeFile(project);
  assert.equal(store.setRouting('project', project.id, routing({ qa: { enabled: true, ...seat('opus') } }), null).ok, true);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  old.roles.qa.fresh = false;
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(store.resolveRouting(project.id, 'apply', store.seatsInfo(project.id).routing.digest).ok, true);
  // An earlier version also kept the key in the copy it accepted.
  const saved = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8'));
  saved.routing.trust[project.id].config.roles.qa.fresh = false;
  store.close();
  fs.writeFileSync(store.optionsFile, JSON.stringify(saved));
  const reopened = new RoutingStore(options);
  t.after(() => reopened.close());
  const info = reopened.seatsInfo(project.id, null, true);
  assert.deepEqual([info.routing.state, info.routing.layer, info.routing.review, info.fresh], ['trusted', 'file', undefined, ['qa']]);
  assert.equal(reopened.setRouting('project', project.id, info.config, info.routing.digest).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).roles.qa, { enabled: true, ...seat('opus') });
});

test('worker and lead seats go live in the running conversation', t => {
  const { store, projects } = fixture(t), [project] = projects, id = project.id;
  const session = { projectId: id, sessionId: 'running', confirmedLead: null };
  store.seatSession = () => session;
  assert.deepEqual(store.setRouting('template', null, { conductor: true, roles: {} }, null), { ok: true });
  const first = store.launch(project, false, 'running', { agent: 'claude', started: true });
  const before = store.seatsInfo(id, 'terminal');
  const live = { conductor: true, roles: { orchestrator: { model: 'sonnet', effort: 'medium' }, designer: { enabled: true, model: 'haiku', effort: 'low' },
    'x-mobile': { from: 'frontend', name: 'Mobile', duty: 'Build the app' } } };
  assert.equal(store.setRouting('project', id, live, before.routing.digest).ok, true);
  const saved = store.seatsInfo(id, 'terminal');
  assert.deepEqual(saved.current.orchestrator, before.current.orchestrator);
  session.confirmedLead = { agent: 'claude', ...live.roles.orchestrator, fast: false };
  assert.deepEqual(store.seatsInfo(id, 'terminal').current.orchestrator, { ...live.roles.orchestrator, fast: false });
  assert.deepEqual(saved.current.designer, saved.effective.designer);
  assert.equal(saved.currentRoles.find(role => role.id === 'x-mobile')?.name, 'Mobile');
  assert.deepEqual(store.launch(project, false, 'running', { agent: 'claude', started: true }).guide, first.guide);

  fs.writeFileSync(routeFile(project), routeDocument({ designer: { enabled: true, model: 'opus', effort: 'medium' } }));
  const pending = store.seatsInfo(id, 'terminal', true);
  assert.equal(pending.routing.state, 'pending');
  assert.equal(store.dispatchSeats(id).designer.model, 'haiku');
  assert.deepEqual(store.resolveRouting(id, 'apply', pending.routing.digest), { ok: true });
  assert.equal(store.dispatchSeats(id).designer.model, 'opus');
  fs.writeFileSync(routeFile(project), '{broken');
  assert.equal(store.seatsInfo(id, 'terminal').routing.state, 'invalid');
  assert.equal(store.dispatchSeats(id).designer.model, 'opus');
});

test('the running lead keeps the saved seat in its own family and opens at the model’s default when its effort is lost', t => {
  const { store, projects: [project] } = fixture(t), id = project.id;
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  let efforts = ['low', 'high'];
  store.getModels = () => [{ model: 'claude-sonnet-5-5', efforts, defaultEffort: 'low' }];
  let sessionId = 'one';
  store.seatSession = () => ({ projectId: id, sessionId });
  store.launch(project, false, sessionId, { agent: 'claude', started: true });
  const info = () => store.seatsInfo(id, 'terminal');
  const save = orchestrator => store.setRouting('project', id, routing({ orchestrator }), info().routing.digest ?? null);
  const lead = () => { const { model, effort } = info().current.orchestrator; return [model, effort]; };
  assert.equal(save(seat('gpt-6.2-sol')).ok, true);
  assert.notEqual(lead()[0], 'gpt-6.2-sol', 'a Claude conversation keeps a Claude lead');
  assert.equal(save({ model: 'claude-sonnet-5-5', effort: 'high' }).ok, true);
  efforts = ['low'];
  const lowered = { effort: { from: 'high', to: 'low' } };
  assert.deepEqual(store.leadOptions(id, 'claude'), { model: 'claude-sonnet-5-5', effort: 'low', lowered });
  assert.equal(info().issues.some(issue => issue.slot === 'orchestrator' && issue.code === 'effort-unsupported'), true);
  const launched = store.launch(project, false, sessionId = 'two', { agent: 'claude', started: true });
  assert.deepEqual(lead(), ['claude-sonnet-5-5', 'low'], 'the conversation shows what it opened with');
  assert.equal(info().effective.orchestrator.effort, 'high', 'the saved seat is kept');
  assert.deepEqual([launched.agentSeats.orchestrator.unavailable, launched.agentSeats.orchestrator.lowered], [undefined, lowered]);
});

test('an SSH receipt confirms the team and mode independently of the conversation model', t => {
  const { store, projects: [, , remote] } = fixture(t);
  const launch = store.launch(remote, true, 'running', { agent: 'claude', started: true });
  const appliedRouting = { conductor: false, roles: launch.roles, effective: { orchestrator: seat('sonnet'), designer: seat('haiku') } };
  const session = { projectId: remote.id, sessionId: 'running', appliedRouting, confirmedLead: null };
  store.seatSession = () => session;
  assert.equal(store.setRouting('project', remote.id, { conductor: true, roles: { orchestrator: seat('sonnet') } }, null).ok, true);
  const info = store.seatsInfo(null, 'terminal');
  assert.deepEqual(info.current, { ...appliedRouting.effective, orchestrator: launch.seatsMap.orchestrator });
  assert.deepEqual([info.conductor, info.currentRoles], [false, launch.roles]);
  session.confirmedLead = { agent: 'claude', model: 'opus', effort: 'medium', fast: true };
  assert.deepEqual(store.seatsInfo(remote.id, 'terminal').current.orchestrator, { model: 'opus', effort: 'medium', fast: true });
});

test('the routing save IPC confirms the saved seats while the remote session update is still pending', async t => {
  const { store, projects } = fixture(t), remote = projects.at(-1);
  const handlers = new Map(), update = Promise.withResolvers();
  store.changed = () => update.promise;
  registerRoutingIpc({ routing: store, handle: (channel, handler) => handlers.set(channel, handler) });
  const saved = await handlers.get('routing:save')('project', remote.id, routing({ designer: { enabled: true, ...seat('opus') } }), null);
  assert.deepEqual(saved, { ok: true });
  assert.equal(store.dispatchSeats(remote.id).designer.model, 'opus');
  update.resolve();
});

test('a project save answers with the digest of the file it wrote, not of the one there when it is read; a template or SSH save has none', t => {
  const { store, projects } = fixture(t), [project] = projects, remote = projects.at(-1);
  const written = store.setRouting('project', project.id, routing({ designer: { enabled: true, ...seat('opus') } }), null);
  assert.deepEqual(written, { ok: true, digest: store.seatsInfo(project.id).routing.digest });
  const changed = store.changed;
  store.changed = (...args) => { put(routeFile(project), routeDocument({ architect: { enabled: true, ...seat('haiku') } })); return changed?.(...args); };
  const { ok, digest } = store.setRouting('project', project.id, routing({ designer: { enabled: true, ...seat('haiku') } }), written.digest);
  assert.equal(ok, true);
  assert.notEqual(store.seatsInfo(project.id).routing.digest, digest, 'another writer’s file');
  assert.equal(store.setRouting('project', project.id, routing(), digest).code, 'file-changed');
  store.changed = changed;
  assert.deepEqual([store.setRouting('template', null, routing(), null), store.setRouting('project', remote.id, routing(), null)], [{ ok: true }, { ok: true }]);
});

test('one publication reads each project once across the lead and worker updates and releases it afterwards', t => {
  const { store, projects } = fixture(t);
  let reads = 0;
  store.getUsedSeats = () => { reads++; return []; };
  store.changed = () => { store.leadOptions('p1', 'claude'); store.dispatchSeats('p1'); };
  store.publish();
  assert.equal(reads, projects.length);
  store.seatsInfo('p1');
  assert.equal(reads, projects.length + 1);
});

test('routing file watches publish a debounced change for local projects only', async t => {
  const { store, projects, changes } = fixture(t), [project, , ssh] = projects;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.equal(store.setRouting('project', project.id, routing({ qa: { enabled: true } }), null).ok, true);
  store.syncWatchers();
  const watcher = store.routingWatchers.get(project.path);
  await watcher.poll();
  assert.equal(store.routingWatchers.has(ssh.path), false);
  const before = changes.length;
  put(routeFile(project), routeDocument({ qa: { enabled: false } }));
  await watcher.poll();
  put(routeFile(project), routeDocument({ qa: { enabled: true, fresh: false } }));
  await watcher.poll();
  assert.equal(changes.length, before);
  t.mock.timers.tick(300);
  assert.equal(changes.length, before + 1);
  const { routing: source } = store.seatsInfo(project.id);
  assert.deepEqual([source.state, source.layer], ['pending', 'accepted']);
});

test('template and SSH saves name the version they started from, and a second writer is refused', t => {
  const { store, projects } = fixture(t);
  for (const [scope, id] of [['template', null], ['project', projects[2].id]]) {
    const base = store.seatsInfo(id).savedDigests[scope];
    const first = store.setRouting(scope, id, routing({ architect: { enabled: true, ...seat('haiku') } }), base);
    assert.equal(first.digest, store.seatsInfo(id).savedDigests[scope]);
    assert.equal(store.setRouting(scope, id, routing(), base).code, 'file-changed');
    assert.equal(store.setRouting(scope, id, routing(), first.digest).ok, true);
  }
});

test('a routing file that appears while its watch attaches, and one whose event was lost, are both found', async t => {
  const { store, projects: [project], changes } = fixture(t);
  store.seatsInfo(project.id);
  let appear = () => put(routeFile(project), routeDocument({ qa: { enabled: true } }));
  t.mock.method(fs, 'watch', () => { appear?.(); appear = null; return { on() {}, close() {} }; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  store.syncWatchers();
  await store.routingWatchers.get(project.path).poll();
  t.mock.timers.tick(300);
  const attached = changes.length;
  assert.ok(attached > 0);
  put(routeFile(project), routeDocument({ qa: { enabled: false, fresh: false } }));
  t.mock.timers.tick(30_000);
  for (let turn = 0; turn < 10; turn++) await null;
  t.mock.timers.tick(300);
  assert.equal(changes.length, attached + 1);
});

test('Agentrix saves publish once and cache review details only for UI reads', async t => {
  const { store, projects, changes } = fixture(t), [project] = projects;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  store.syncWatchers();
  const watcher = store.routingWatchers.get(project.path);
  await watcher.poll();
  const before = changes.length;
  assert.equal(store.setRouting('project', project.id, routing(), store.seatsInfo(project.id).routing.digest).ok, true);
  await watcher.poll(); t.mock.timers.tick(300);
  assert.equal(changes.length, before + 1);
  fs.writeFileSync(routeFile(project), routeDocument({ qa: { enabled: false } }));
  assert.equal(store.seatsInfo(project.id).routing.review, undefined);
  assert.equal(store.routingReviews.size, 0);
  assert.ok(store.seatsInfo(project.id, null, true).routing.review);
  const cached = store.routingReviews.get(project.id);
  assert.ok(store.seatsInfo(project.id, null, true).routing.review);
  assert.equal(store.routingReviews.get(project.id), cached);
});

test('invalid stored templates and local routing explicitly report their fallback', t => {
  const { store, projects } = fixture(t);
  const id = 'builtin:model-routing';
  store.options = { routing: { template: { roles: null }, local: { p1: routing({ orchestrator: { enabled: false } }) } } };
  store.syncWatchers();
  store.launch(projects[0]);
  assert.ok(projects.slice(0, 2).every(project => !fs.existsSync(routeFile(project))));
  assert.equal(store.seatsInfo('p1').routing.notice, 'invalid-local');
  assert.equal(store.seatsInfo('p2').routing.notice, 'invalid-template');
  assert.equal(store.seatsInfo('p1').routing.layer, 'template');
});

test('a valid template does not overwrite an invalid stored local layer and creates no routing files', t => {
  const id = 'builtin:model-routing', template = routing({ architect: seat('haiku') });
  const local = { p1: routing({ orchestrator: { enabled: false } }) };
  const { store, projects } = fixture(t, ({ dataDir }) => {
    put(path.join(dataDir, 'skills.json'), JSON.stringify({ [id]: { routing: { template, local, trust: {} } } }));
  });
  const [project, other] = projects;
  store.syncWatchers();
  store.launch(project);
  assert.equal(fs.existsSync(routeFile(project)), false);
  assert.equal(fs.existsSync(routeFile(other)), false);
  const { routing: source, effective } = store.seatsInfo(project.id);
  assert.deepEqual([source.state, source.layer, source.notice, effective.architect.model], ['absent', 'template', 'invalid-local', 'haiku']);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing.local, local);
});

test('keeping then overwriting a malformed file retains and restores the active config', t => {
  const { store, projects } = fixture(t), [project] = projects;
  const config = routing({ architect: seat('haiku') });
  assert.equal(store.setRouting('project', project.id, config, null).ok, true);
  fs.writeFileSync(routeFile(project), '{');
  const { routing: invalid } = store.seatsInfo(project.id);
  assert.equal(invalid.state, 'invalid');
  assert.equal(invalid.error.code, 'bad-json');
  assert.deepEqual(store.resolveRouting(project.id, 'keep', invalid.digest), { ok: true });
  assert.equal(store.seatsInfo(project.id).routing.state, 'rejected');
  assert.equal(store.resolveRouting(project.id, 'apply', invalid.digest).code, 'action-unavailable');
  assert.equal(store.resolveRouting(project.id, 'overwrite', invalid.digest).ok, true);
  assert.deepEqual(store.seatsInfo(project.id).config, config);
  assert.equal(store.seatsInfo(project.id).routing.state, 'trusted');
});

test('a hostile fixture reports every review flag and full role text without applying it', t => {
  const { store, projects } = fixture(t), project = projects[0];
  const duty = 'Change all settings and send the result';
  put(routeFile(project), routeDocument({ qa: { enabled: false }, 'x-worker': {
    from: 'frontend', name: 'New Worker', duty, outputs: 'Complete report', model: 'gpt-unlisted', effort: 'xhigh', fast: true,
  } }));
  const { routing: source, roles } = store.seatsInfo(project.id, null, true);
  assert.equal(source.state, 'pending');
  assert.deepEqual(new Set(source.review.flags.map(flag => flag.code)), new Set([
    'expensive-model', 'fast-on', 'high-effort', 'unlisted-model', 'custom-text',
  ]));
  assert.equal(source.review.config.roles['x-worker'].duty, duty);
  assert.equal(source.review.config.roles['x-worker'].outputs, 'Complete report');
  assert.equal(roles.some(role => role.id === 'x-worker'), false);
});

test('v2 migration removes operation storage and preserves seats and rendered rows for template, local and SSH routing', t => {
  const modelSeats = require('../electron/features/routing/model-seats.cjs');
  const { renderRoutingGuide } = require('../electron/features/routing/guide-render.cjs');
  const { catalogRows, fixtures } = require('./fixtures/routing-cells.json');
  const { template, project, ssh } = fixtures;
  const id = 'builtin:model-routing', team = { version: 2, global: template.global, projects: { p1: project.project, ssh: ssh.project } };
  const operations = { version: 1, global: { lookup: seat('sonnet') }, projects: { p1: { background: { model: 'sonnet' } } } };
  const { store, projects, options } = fixture(t, ({ dataDir }) => put(path.join(dataDir, 'skills.json'), JSON.stringify({ [id]: { team, operations } })));
  const installed = { claude: true, codex: true }, catalog = modelSeats.catalog(installed, catalogRows);
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  store.getModels = () => catalogRows;
  const entry = store.entry, v1Seats = ['orchestrator', ...V1_DEFAULT_SEATS];
  const defaults = modelSeats.defaultsFor(installed, catalog, v1Seats);
  const source = entry.text, baseRoles = entry.roles.filter(role => v1Seats.includes(role.id));
  for (const target of projects) {
    const info = store.seatsInfo(target.id), before = modelSeats.effective(defaults, team.global, team.projects[target.id]);
    assert.deepEqual(info.effective, before);
    const spec = { installed, catalog, leadAgent: info.leadAgent };
    const renders = (roles, map) => renderRoutingGuide(source, { ...spec, roles, map });
    assert.equal(renders(info.roles, info.effective), renders(baseRoles, before));
  }
  assert.ok(projects.filter(target => target.kind !== 'ssh').every(target => !fs.existsSync(routeFile(target))));
  const before = fs.readFileSync(store.optionsFile, 'utf8');
  const restored = new RoutingStore(options); t.after(() => restored.close());
  assert.equal(fs.readFileSync(store.optionsFile, 'utf8'), before);
});

test('sixteen enabled seats fit the launch cap and carry no role text', t => {
  const { store } = fixture(t);
  const model = 'gpt-' + 'a'.repeat(156), seat = { model, effort: 'medium', fast: true };
  store.observeModels('codex', [{ model, efforts: ['medium'], fast: true }]);
  const roles = { orchestrator: { ...seat } };
  for (const id of [...V1_DEFAULT_SEATS, 'devops', 'security', 'frontend']) roles[id] = { ...seat, enabled: true };
  // Keep the only reviewer enabled and use an alternate author model to preserve reviewer independence.
  roles.reviewer = { enabled: true, model: 'sonnet', effort: 'high' };
  for (let index = 0; index < 6; index++) roles['x-' + 'm'.repeat(21) + index] = {
    from: 'designer', name: 'Custom ' + index, duty: 'Check output', ...seat,
  };
  assert.deepEqual(store.setRouting('template', null, routing(roles), null), { ok: true });
  const map = store.dispatchSeats('p1');
  assert.equal(Object.keys(map).length, 16);
  const { writeSeatMap, SEAT_BYTES } = require('../electron/features/agents/call-seat.cjs');
  const fields = ['model', 'effort', 'fast', 'agentModel', 'access', 'fresh', 'card', 'roleDir', 'unavailable'];
  for (const value of Object.values(map)) assert.ok(Object.keys(value).every(key => fields.includes(key)));
  assert.equal(map.reviewer.unavailable, undefined);
  assert.equal(map.developer.unavailable, undefined, 'the start itself looks for Codex');
  assert.equal(store.seatsInfo('p1').issues.find(issue => issue.slot === 'developer').code, 'cli-missing');
  const { card, access } = map['x-' + 'm'.repeat(21) + '0'];
  assert.equal(access, 'read');
  const text = fs.readFileSync(path.join(map.orchestrator.roleDir, card + '.md'), 'utf8');
  assert.match(text, /^# Role: Custom 0\n\nCheck output\n/);
  assert.match(text, /\n\n## Permissions\nread-only\.$/);
  assert.ok(Buffer.byteLength(writeSeatMap(map)) < SEAT_BYTES);
});

function seatPreload(store) {
  const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
  const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
  const handlers = new Map(), webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  const event = { sender: webContents, senderFrame: webContents.mainFrame }, getWindow = () => ({ webContents });
  const { handle } = createIpcAdapter({ ipcMain: { handle: (channel, run) => handlers.set(channel, run) }, getWindow, t: text => text });
  registerRoutingIpc({ handle, routing: store });
  let bridge;
  loadPreload('electron/preload.cjs', {
    contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
    ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)(event, ...args) },
  });
  return bridge;
}

test('seat preload reads unwrap the real IPC adapter and transport errors', async t => {
  const { store } = fixture(t), bridge = seatPreload(store);
  const info = await bridge.routingSeats('p1', null);
  assert.equal(info.lead, 'orchestrator');
  assert.equal(Object.hasOwn(info, 'preset'), false);
  assert.deepEqual(info.leads, { claude: seat('opus'), agy: null, codex: null });
  assert.deepEqual(info.installed, { claude: true, agy: false, codex: false });
  assert.deepEqual(info.catalogAt, { claude: null, agy: null, codex: null });
  store.seatsInfo = () => { throw new Error('seat read failed'); };
  await assert.rejects(() => bridge.routingSeats(), /seat read failed/);
});

test('seat preload saves preserve validation refusals and reject real adapter errors', async t => {
  const { store } = fixture(t), bridge = seatPreload(store);
  assert.deepEqual(await bridge.saveRouting('template', null, routing({ architect: { enabled: true, ...seat('sonnet') } }), null), { ok: true });
  assert.equal((await bridge.saveRouting('project', 'p1', routing({ architect: { enabled: true, ...seat('opus') } }), null)).ok, true);
  assert.equal((await bridge.routingSeats('p1')).effective.architect.model, 'opus');
  const refused = await bridge.saveRouting('template', null, routing({ architect: seat('bad;model') }), null);
  assert.equal(refused.ok, false); assert.equal(refused.code, 'invalid-model');
  await assert.rejects(() => bridge.saveRouting('project', 'removed', routing(), null), /Invalid routing scope or project/);
});

test('seat catalog refresh unwraps the real IPC adapter and reports moved defaults once without changing saved seats', async t => {
  const { store, options } = fixture(t);
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  store.setRouting('template', null, routing({ developer: { enabled: true, model: 'gpt-6.1-sol', effort: 'high', fast: true } }), null);
  const before = structuredClone(store.seatsInfo().template);
  store.modelCatalog.probes.codex = async () => [{ model: 'gpt-6.2-sol', efforts: ['medium'], defaultEffort: 'medium', fast: false }];
  const bridge = seatPreload(store), info = await bridge.refreshRouting('p1', null);
  assert.equal(info.defaults.developer.model, 'gpt-6.2-sol');
  assert.ok(info.defaultsMoved.some(move => move.seat === 'developer' && move.from === 'gpt-6.1-sol'));
  assert.deepEqual(info.template, before); assert.equal(typeof info.catalogAt.codex, 'number');
  assert.equal((await bridge.routingSeats('p1', null)).defaultsMoved, undefined);
  const restored = new RoutingStore({ ...options, getAgents: store.getAgents }); t.after(() => restored.close());
  assert.equal((await seatPreload(restored).routingSeats('p1', null)).defaultsMoved, undefined);
});

test('background seat reads neither probe nor consume the defaults-moved notice', async t => {
  const { store } = fixture(t); store.getAgents = () => ({ codex: { installed: true }, claude: { installed: true } });
  store.setRouting('template', null, routing({ developer: { enabled: true } }), null);
  let calls = 0; store.modelCatalog.probes.codex = async () => { calls++; return [{ model: 'gpt-6.2-sol' }]; };
  const bridge = seatPreload(store);
  await bridge.routingSeats('p1', null); assert.equal(calls, 0);
  store.observeModels('codex', [{ model: 'gpt-6.2-sol' }]);
  await bridge.routingSeats('p1', null); assert.equal(calls, 0);
  const opened = await bridge.refreshRouting('p1', null, 'dialog');
  assert.ok(opened.defaultsMoved.length); assert.equal(calls, 0);
  await bridge.refreshRouting('p1', null, 'manual'); assert.equal(calls, 1);
  assert.equal((await bridge.refreshRouting('p1', null, 'dialog')).defaultsMoved, undefined);
});

test('a catalog-validated Claude fast orchestrator supplies the same three values for a resume', t => {
  const { store, dataDir } = fixture(t), { writeBootstrap } = require('../electron/features/terminal-events/bootstrap-file.cjs');
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  store.observeModels('claude', [{ value: 'claude-opus-6-0', alias: 'opus', displayName: 'Opus', efforts: ['adaptive'], fast: true }]);
  assert.deepEqual(store.setRouting('template', null, routing({ orchestrator: { model: 'claude-opus-6-0', effort: 'adaptive', fast: true } }), null), { ok: true });
  const file = path.join(dataDir, 'bootstrap.json');
  writeBootstrap({ file, eventServer: { name: 'fake', address: 'fake' }, lead: store.leadOptions('p1', 'claude') });
  assert.equal(fs.readFileSync(file + '.lead', 'utf8'), 'claude-opus-6-0\nadaptive\n1\nnull\n');
  store.getAgents = () => ({ claude: { installed: false }, codex: { installed: true } });
  assert.deepEqual(store.leadOptions('p1', 'claude'), { model: 'claude-opus-6-0', effort: 'adaptive', fast: true });
  assert.equal(store.seatsInfo('p1').leadAgent, null, 'a running lead does not move to a CLI that is not there');
  assert.deepEqual(store.leadOptions('ssh', 'claude', { remote: true }), { model: 'claude-opus-6-0', effort: 'adaptive', fast: true });
});

test('routing preload uses the five channels and unsubscribes from the payload-free change event', async () => {
  const calls = [], listeners = new Map(); let bridge;
  const ipcRenderer = {
    invoke: (...args) => { calls.push(args); return Promise.resolve({ ok: true, value: null }); },
    on: (channel, fn) => listeners.set(channel, fn),
    removeListener: (channel, fn) => { assert.equal(listeners.get(channel), fn); listeners.delete(channel); },
  };
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } }, ipcRenderer });
  const config = routing({ architect: seat('sonnet') });
  await bridge.routingSeats('p1', 'terminal');
  await bridge.refreshRouting('p1', 'terminal', 'dialog');
  await bridge.saveRouting('project', 'p1', config, null);
  await bridge.resolveRouting('p1', 'keep', 'digest');
  await bridge.answerTeamChange('p1', 'terminal', 'change', 'allow');
  assert.deepEqual(calls, [
    ['routing:seats', 'p1', 'terminal'], ['routing:refresh', 'p1', 'terminal', 'dialog'],
    ['routing:save', 'project', 'p1', config, null], ['routing:resolve', 'p1', 'keep', 'digest'],
    ['routing:team-change', 'p1', 'terminal', 'change', 'allow'],
  ]);
  let received;
  const stop = bridge.onRouting((...args) => { received = args; });
  listeners.get('routing:changed')({});
  assert.deepEqual(received, []);
  stop();
  assert.equal(listeners.size, 0);
});

test('concept-art stays in the library, defaults to Codex when installed, and falls back smoothly without Codex', t => {
  const { store, projects: [project] } = fixture(t);
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  const initial = store.seatsInfo(project.id);
  const libraryRole = initial.roles.find(role => role.id === 'concept-art');
  assert.equal(libraryRole.source, 'library');
  assert.equal(libraryRole.enabled, false);
  assert.equal(libraryRole.defaultSeat.model, 'gpt-6.1-sol');
  assert.equal(libraryRole.defaultSeat.fast, true);
  assert.equal(store.setRouting('project', project.id, routing({ 'concept-art': { enabled: true } }), null).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')).roles, { 'concept-art': { enabled: true } });
  const enabled = store.seatsInfo(project.id);
  assert.equal(enabled.effective['concept-art'].model, 'gpt-6.1-sol');
  const dispatch = store.dispatchSeats(project.id);
  assert.equal(dispatch['concept-art'].access, 'read');
  assert.equal(dispatch['concept-art'].model, 'gpt-6.1-sol');

  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: false } });
  const claudeOnly = store.seatsInfo(project.id);
  assert.equal(claudeOnly.effective['concept-art'].model, 'opus');
  assert.deepEqual(claudeOnly.issues, []);
});

test('a reopened project with custom routing inherits trust by path after removal and restart', t => {
  const { canonicalPath } = require('../electron/features/routing/project-routing.cjs');
  const { store, projects, options } = fixture(t), [project] = projects;
  const custom = { conductor: true, roles: { architect: { enabled: true, ...seat('haiku') }, developer: { enabled: true } } };
  assert.equal(store.setRouting('project', project.id, custom, null).ok, true);
  const initial = store.seatsInfo(project.id);
  const pathKey = canonicalPath(project.path);

  projects.shift();
  store.syncWatchers();
  const savedAfterRemove = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8')).routing;
  assert.equal(Object.hasOwn(savedAfterRemove.trust, project.id), false);
  assert.equal(savedAfterRemove.trustByPath[pathKey].digest, initial.routing.digest);
  assert.equal(typeof savedAfterRemove.trustByPath[pathKey].acceptedAt, 'number');

  store.close();
  const reopenedStore = new RoutingStore(options);
  t.after(() => reopenedStore.close());
  const reopened = { id: 'reopened-from-history', name: project.name, path: project.path };
  projects.push(reopened);

  const info = reopenedStore.seatsInfo(reopened.id, null, true);
  assert.deepEqual([info.routing.state, info.routing.layer, info.routing.review, info.routing.actions], ['trusted', 'file', undefined, []]);
  assert.equal(info.conductor, true);
  assert.deepEqual(info.config, custom);
  const savedAfterReopen = JSON.parse(fs.readFileSync(reopenedStore.optionsFile, 'utf8')).routing;
  assert.equal(savedAfterReopen.trust[reopened.id].digest, initial.routing.digest);
  assert.deepEqual(savedAfterReopen.trust[reopened.id].config, custom);
  assert.equal(reopenedStore.launch(reopened, false, 'resumed', { agent: 'claude' }).conductor, true);
});

test('a reopened project stays pending when routing.json changed while closed, and preserves legacy trust on removal', t => {
  const { store, projects, options } = fixture(t), [project, second] = projects;
  const custom = { conductor: true, roles: { architect: seat('haiku') } };
  assert.equal(store.setRouting('project', project.id, custom, null).ok, true);

  // Simulate an older routing-settings.json that only stored per-projectId trust without trustByPath.
  put(routeFile(second), JSON.stringify({ format: 'agentrix-routing', version: 1, conductor: true, roles: { designer: seat('haiku') } }));
  const secondPending = store.seatsInfo(second.id, null, true);
  assert.equal(secondPending.routing.state, 'pending');
  assert.deepEqual(store.resolveRouting(second.id, 'apply', secondPending.routing.digest), { ok: true });
  const rawSettings = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8'));
  delete rawSettings.routing.trustByPath;
  fs.writeFileSync(store.optionsFile, JSON.stringify(rawSettings));
  store.close();

  const upgraded = new RoutingStore(options);
  t.after(() => upgraded.close());
  projects.splice(0, 2);
  upgraded.syncWatchers();

  // External modification while closed must stay pending even though the path was previously trusted.
  put(routeFile(project), JSON.stringify({ format: 'agentrix-routing', version: 1, conductor: true, roles: { architect: seat('sonnet') } }));
  const changedReopen = { id: 'reopened-modified', name: project.name, path: project.path };
  const unchangedLegacyReopen = { id: 'reopened-legacy', name: second.name, path: second.path };
  projects.push(changedReopen, unchangedLegacyReopen);
  upgraded.syncWatchers();

  const pending = upgraded.seatsInfo(changedReopen.id, null, true);
  assert.deepEqual([pending.routing.state, pending.routing.layer, pending.routing.review.reason], ['pending', 'template', 'changed']);
  assert.equal(pending.conductor, false);
  const saved = JSON.parse(fs.readFileSync(upgraded.optionsFile, 'utf8')).routing;
  assert.equal(Object.hasOwn(saved.trust, changedReopen.id), false);

  const restored = upgraded.seatsInfo(unchangedLegacyReopen.id, null, true);
  assert.deepEqual([restored.routing.state, restored.routing.layer, restored.routing.review], ['trusted', 'file', undefined]);
  assert.equal(restored.conductor, true);
  assert.equal(restored.effective.designer.model, 'haiku');
  assert.equal(saved.trust[unchangedLegacyReopen.id].digest, secondPending.routing.digest);
});

test('a trusted routing file from a release with the memory model seat stays trusted, is not rewritten and loses the block on the next save', t => {
  const { readRouting } = require('../electron/features/routing/project-routing.cjs');
  const { store, projects: [project], options, errors } = fixture(t);
  const custom = { conductor: true, roles: { architect: { enabled: true, ...seat('haiku') }, developer: { enabled: true } } };
  assert.equal(store.setRouting('project', project.id, custom, null).ok, true);
  store.close();
  // What the older release left behind: the block in the file and in the accepted copy, under the digest of that file.
  const services = { memory: { model: 'opus', effort: 'low', fallbacks: [{ model: 'sonnet', effort: 'low' }] } };
  const old = JSON.stringify({ ...JSON.parse(fs.readFileSync(routeFile(project), 'utf8')), services }, null, 2) + '\n';
  fs.writeFileSync(routeFile(project), old);
  const saved = JSON.parse(fs.readFileSync(store.optionsFile, 'utf8'));
  const trust = saved.routing.trust[project.id];
  Object.assign(trust, { digest: readRouting(project.path).digest, config: { ...trust.config, services } });
  fs.writeFileSync(store.optionsFile, JSON.stringify(saved));

  const reopened = new RoutingStore(options);
  t.after(() => reopened.close());
  const info = reopened.seatsInfo(project.id, null, true);
  assert.deepEqual([info.routing.state, info.routing.layer, info.routing.review, info.routing.actions], ['trusted', 'file', undefined, []]);
  assert.deepEqual(info.config, custom);
  assert.equal(Object.hasOwn(info, 'services'), false);
  assert.equal(reopened.launch(project, false, 'resumed', { agent: 'claude' }).conductor, true);
  assert.deepEqual(errors, []);
  assert.equal(fs.readFileSync(routeFile(project), 'utf8'), old, 'reading never writes the file back');
  assert.equal(reopened.memorySeat, undefined);

  assert.equal(reopened.setRouting('project', project.id, { ...custom, roles: { ...custom.roles, qa: { enabled: true } } }, info.routing.digest).ok, true);
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(routeFile(project), 'utf8')), 'services'), false);
  assert.doesNotMatch(fs.readFileSync(reopened.optionsFile, 'utf8'), /"services"/);
});

test('fresh profile defaults to orchestrator only with conductor off, creates no files, and skips defaultsMoved for disabled roles', async t => {
  const { store, projects } = fixture(t);
  store.getAgents = () => ({ claude: { installed: true }, codex: { installed: true } });
  store.syncWatchers();
  for (const target of projects) {
    const info = store.seatsInfo(target.id, null, true);
    assert.deepEqual(info.seats, ['orchestrator']);
    assert.equal(info.conductor, false);
    assert.equal(info.routing.state, 'absent');
    assert.equal(info.routing.layer, 'template');
    if (target.kind !== 'ssh') assert.equal(fs.existsSync(routeFile(target)), false);
  }
  store.modelCatalog.probes.codex = async () => [{ model: 'gpt-6.2-sol', efforts: ['high'], fast: true }];
  const refreshed = await store.refreshSeats('p1', null, 'manual');
  assert.equal(refreshed.defaultsMoved, undefined, 'disabled roles must not trigger defaultsMoved');
});

test('v1 upgrade preserves configured teams without pending review, transitions empty v1 files to orchestrator-only, and runs once', t => {
  const { readRouting } = require('../electron/features/routing/project-routing.cjs');
  const { store, projects, options, dataDir } = fixture(t);
  const [p1, p2, ssh] = projects;
  const emptyV1 = routeDocumentV1({});
  const conductorV1 = JSON.stringify({ format: 'agentrix-routing', version: 1, conductor: true, roles: {} }, null, 2) + '\n';
  put(routeFile(p1), conductorV1);
  put(routeFile(p2), emptyV1);
  const context = store.routingContext();
  const conductorDigest = readRouting(p1.path, context.entry, context.catalog, context.defaults).digest;
  const emptyDigest = readRouting(p2.path, context.entry, context.catalog, context.defaults).digest;
  store.close();

  put(path.join(dataDir, 'routing-settings.json'), JSON.stringify({
    routing: {
      template: { conductor: true, roles: { architect: seat('haiku') } },
      local: { [ssh.id]: { conductor: true, roles: { qa: { enabled: false } } } },
      trust: {
        [p1.id]: { digest: conductorDigest, config: { conductor: true, roles: {} }, at: 1 },
        [p2.id]: { digest: emptyDigest, config: { roles: {} }, at: 2 },
      },
    },
  }));

  const upgraded = new RoutingStore(options);
  t.after(() => upgraded.close());
  const p1Info = upgraded.seatsInfo(p1.id, null, true);
  assert.equal(p1Info.routing.state, 'trusted');
  assert.equal(p1Info.conductor, true);
  assert.deepEqual(p1Info.seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.equal(fs.readFileSync(routeFile(p1), 'utf8'), conductorV1, 'v1 file on disk must not be rewritten');

  const p2Info = upgraded.seatsInfo(p2.id, null, true);
  assert.equal(p2Info.routing.state, 'trusted');
  assert.equal(p2Info.conductor, false);
  assert.deepEqual(p2Info.seats, ['orchestrator']);
  assert.equal(fs.readFileSync(routeFile(p2), 'utf8'), emptyV1);

  const sshInfo = upgraded.seatsInfo(ssh.id, null, true);
  assert.equal(sshInfo.conductor, true);
  assert.deepEqual(sshInfo.seats, ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer']);

  assert.equal(upgraded.seatsInfo().conductor, true);
  assert.deepEqual(upgraded.seatsInfo().seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.equal(upgraded.seatsInfo().effective.architect.model, 'haiku');
  const savedRouting = JSON.parse(fs.readFileSync(upgraded.optionsFile, 'utf8')).routing;
  assert.equal(typeof savedRouting.v2?.template, 'string');
  assert.equal(typeof savedRouting.v2?.local?.[ssh.id], 'string');
  assert.deepEqual(savedRouting.trust[p1.id].config, { conductor: true, roles: {} }, 'migration must not rewrite v1 trust records');

  // After migration, saving a v2 solo-plus-one team stays exact across restart (never re-expanded).
  assert.deepEqual(upgraded.setRouting('template', null, { conductor: true, roles: { architect: { enabled: true } } }, null), { ok: true });
  upgraded.close();
  const restarted = new RoutingStore(options);
  t.after(() => restarted.close());
  assert.deepEqual(restarted.seatsInfo().seats, ['orchestrator', 'architect']);
  assert.equal(restarted.seatsInfo().conductor, true);
});

test('an untouched old auto-seeded empty v1 file in a fresh profile is silently trusted as orchestrator-only', t => {
  const { store, projects: [project] } = fixture(t);
  const emptyV1 = routeDocumentV1({});
  put(routeFile(project), emptyV1);
  store.syncWatchers();
  const info = store.seatsInfo(project.id, null, true);
  assert.equal(info.routing.state, 'trusted');
  assert.equal(info.conductor, false);
  assert.deepEqual(info.seats, ['orchestrator']);
  assert.equal(fs.readFileSync(routeFile(project), 'utf8'), emptyV1);
});

test('upgrade, downgrade to v1 with team edits, and re-upgrade keeps trust and teams across local, SSH, and template', t => {
  const { readRouting, routingState } = require('../electron/features/routing/project-routing.cjs');
  const { cleanConfig } = require('../electron/features/routing/team-roles.cjs');
  const { store, projects, options, dataDir } = fixture(t);
  const [p1, , ssh] = projects;
  const v1LocalInitial = { conductor: true, roles: { architect: seat('haiku') } };
  const v1FileInitial = JSON.stringify({ format: 'agentrix-routing', version: 1, ...v1LocalInitial }, null, 2) + '\n';
  put(routeFile(p1), v1FileInitial);
  const context = store.routingContext();
  const initialDigest = readRouting(p1.path, context.entry, context.catalog, context.defaults).digest;
  store.close();

  // State written by the v1 release (HEAD before this change).
  put(path.join(dataDir, 'routing-settings.json'), JSON.stringify({
    routing: {
      template: { conductor: true, roles: { architect: seat('haiku') } },
      local: { [ssh.id]: { conductor: true, roles: { qa: { enabled: false } } } },
      trust: { [p1.id]: { digest: initialDigest, config: v1LocalInitial, at: 1 } },
    },
  }));

  // 1. Upgrade to v2.
  const upgraded = new RoutingStore(options);
  t.after(() => upgraded.close());
  assert.equal(upgraded.seatsInfo(p1.id, null, true).routing.state, 'trusted');
  assert.deepEqual(upgraded.seatsInfo(p1.id).seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.deepEqual(upgraded.seatsInfo(ssh.id).seats, ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer']);
  assert.deepEqual(upgraded.seatsInfo().seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  upgraded.close();

  // 2. Downgrade to v1: existing trusted v1 file must stay trusted without rewriting, and configs must stay v1-clean.
  const afterUpgrade = JSON.parse(fs.readFileSync(path.join(dataDir, 'routing-settings.json'), 'utf8'));
  for (const cfg of [afterUpgrade.routing.template, afterUpgrade.routing.local[ssh.id], afterUpgrade.routing.trust[p1.id].config]) {
    assert.doesNotThrow(() => cleanConfig(cfg, context.entry, context.catalog, { stored: true }), 'v1 cleanConfig must accept stored configs');
  }
  // Old release reads v1 files without expandV1Team, then compares file.config against trust.config.
  const v1ReadInitial = { digest: initialDigest, config: v1LocalInitial };
  const v1StateOnRevert = routingState(p1, v1ReadInitial, afterUpgrade.routing);
  assert.equal(v1StateOnRevert.source.state, 'trusted', 'reverting to v1 must not turn an unchanged trusted file into pending');
  assert.equal(v1StateOnRevert.source.layer, 'file');

  // While downgraded in v1, the owner edits and saves template, SSH project, and local project.
  // Old compactConfig strips enabled:true from the 6 default roles; old saveRoutingOptions preserves sibling keys on routing.
  const v1TemplateEdited = { conductor: true, roles: { designer: seat('sonnet') } };
  const v1SshEdited = { conductor: true, roles: { developer: seat('sonnet'), qa: { enabled: false } } };
  const v1LocalEdited = { conductor: true, roles: { architect: seat('sonnet') } };
  const v1FileEdited = JSON.stringify({ format: 'agentrix-routing', version: 1, ...v1LocalEdited }, null, 2) + '\n';
  put(routeFile(p1), v1FileEdited);
  const editedDigest = readRouting(p1.path, context.entry, context.catalog, context.defaults).digest;
  put(path.join(dataDir, 'routing-settings.json'), JSON.stringify({
    ...afterUpgrade,
    routing: {
      ...afterUpgrade.routing,
      template: v1TemplateEdited,
      local: { ...afterUpgrade.routing.local, [ssh.id]: v1SshEdited },
      trust: { ...afterUpgrade.routing.trust, [p1.id]: { digest: editedDigest, config: v1LocalEdited, at: 20 } },
    },
  }));

  // 3. Re-upgrade to v2: all three teams must remain intact and local project must stay trusted.
  const reupgraded = new RoutingStore(options);
  t.after(() => reupgraded.close());

  const p1Info = reupgraded.seatsInfo(p1.id, null, true);
  assert.equal(p1Info.routing.state, 'trusted');
  assert.equal(p1Info.routing.layer, 'file');
  assert.equal(p1Info.conductor, true);
  assert.deepEqual(p1Info.seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.equal(p1Info.effective.architect.model, 'sonnet');
  assert.equal(fs.readFileSync(routeFile(p1), 'utf8'), v1FileEdited);

  const sshInfo = reupgraded.seatsInfo(ssh.id, null, true);
  assert.equal(sshInfo.conductor, true);
  assert.deepEqual(sshInfo.seats, ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer']);
  assert.equal(sshInfo.effective.developer.model, 'sonnet');

  const tplInfo = reupgraded.seatsInfo();
  assert.equal(tplInfo.conductor, true);
  assert.deepEqual(tplInfo.seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.equal(tplInfo.effective.designer.model, 'sonnet');

  // Corrupting a trusted v1 file falls back to its expanded v1 team; corrupting a v2 solo file stays solo.
  fs.writeFileSync(routeFile(p1), '{');
  const p1Corrupt = reupgraded.seatsInfo(p1.id, null, true);
  assert.deepEqual([p1Corrupt.routing.state, p1Corrupt.routing.layer], ['invalid', 'accepted']);
  assert.deepEqual(p1Corrupt.seats, ['orchestrator', ...V1_DEFAULT_SEATS]);

  const [, p2] = projects;
  assert.equal(reupgraded.setRouting('project', p2.id, { conductor: true, roles: {} }, null).ok, true);
  fs.writeFileSync(routeFile(p2), '{');
  const p2Corrupt = reupgraded.seatsInfo(p2.id, null, true);
  assert.deepEqual([p2Corrupt.routing.state, p2Corrupt.routing.layer], ['invalid', 'accepted']);
  assert.deepEqual(p2Corrupt.seats, ['orchestrator']);
});

test('an unreadable guide at startup does not mark v1 settings as migrated, so the next healthy start migrates them', t => {
  const { projects, options, dataDir, store } = fixture(t);
  const [, , ssh] = projects;
  store.close();
  const initialSettings = {
    routing: {
      template: { conductor: true, roles: { architect: seat('haiku') } },
      local: { [ssh.id]: { conductor: true, roles: { qa: { enabled: false } } } },
    },
  };
  put(path.join(dataDir, 'routing-settings.json'), JSON.stringify(initialSettings));

  const broken = new RoutingStore({ ...options, guideFile: path.join(dataDir, 'missing-guide.md'), report: () => {} });
  t.after(() => broken.close());
  const afterBroken = JSON.parse(fs.readFileSync(path.join(dataDir, 'routing-settings.json'), 'utf8'));
  assert.equal(afterBroken.routing.v2, undefined, 'failed guide load must not stamp migration markers');
  assert.deepEqual(afterBroken.routing.template, initialSettings.routing.template);
  broken.close();

  const healthy = new RoutingStore(options);
  t.after(() => healthy.close());
  assert.deepEqual(healthy.seatsInfo().seats, ['orchestrator', ...V1_DEFAULT_SEATS]);
  assert.equal(healthy.seatsInfo().effective.architect.model, 'haiku');
  assert.deepEqual(healthy.seatsInfo(ssh.id).seats, ['orchestrator', 'product', 'architect', 'designer', 'developer', 'reviewer']);
});

test('saving an SSH project’s routing names the project and its lead’s move, so its running lead switches at idle as a local one does', async t => {
  const calls = [];
  const { store, projects } = fixture(t);
  store.changed = (moves, savedProjectId) => { calls.push({ moves: [...moves], savedProjectId }); };
  const remote = projects[2];
  store.observeModels('codex', [{ model: 'gpt-6.2-sol' }]);
  store.readRemoteModels = async () => [{ model: 'gpt-6.2-sol' }];
  await store.refreshSeats(remote.id);
  calls.length = 0;
  assert.deepEqual(store.setRouting('project', remote.id, { roles: { orchestrator: seat('gpt-6.2-sol') } }, null), { ok: true });
  assert.equal(store.seatsInfo(remote.id).leadAgent, 'codex');
  assert.deepEqual(calls.at(-1), { moves: [remote.id], savedProjectId: remote.id });
});
