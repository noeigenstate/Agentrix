// A pane with a saved conversation goes on with it, in its own program, also while main still looks for the programs: only a lead the owner
// chose since starts another one, and then a new conversation, never the newest one in the folder.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { registerNativeRequests } = require('../electron/app/application-ipc.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');

const SAVED = '11111111-1111-4111-8111-111111111111', NEWEST = '22222222-2222-4222-8222-222222222222';
const READY = { installed: true, version: '1.0.0' }, GONE = { installed: false };
const CLAUDE = { model: 'opus', effort: 'high' }, CODEX = { model: 'gpt-6.1-sol', effort: 'high' };

function routing(t, found, project) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-saved-program-'));
  const r = { dir, found: { claude: GONE, codex: GONE, agy: GONE, ...found }, told: 0 };
  Object.assign(project, { path: path.join(dir, 'app') });
  fs.mkdirSync(project.path);
  const store = r.store = new RoutingStore({ dataDir: path.join(dir, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => r.found, report: assert.fail, changed: () => { r.told++; } });
  r.info = () => store.seatsInfo('p');
  r.choose = seat => store.setRouting('project', 'p', { roles: { orchestrator: seat } }, r.info().routing.digest ?? null);
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return r;
}

// The real host, router and routing over fake programs, whose newest conversation in the folder is NEWEST.
async function main(t, { found = { claude: READY, codex: READY }, restore = { terminal: true, codex: true, threadId: SAVED }, chosen } = {}) {
  const project = { id: 'p', restore, terminals: [] }, r = routing(t, found, project), opened = [], handlers = new Map(), moves = [];
  const looks = { claude: Promise.withResolvers(), codex: Promise.withResolvers() };
  const load = agent => async () => () => ({ facts: () => [], usage: { summary: () => ({}) }, setBilling() {}, onAvailabilityChange: () => () => {}, close() {},
    history: async () => ({ id: NEWEST, at: 1 }),
    create(spec) {
      const open = async () => { opened.push([agent, spec.providerSessionId]); return {}; };
      return { start: open, resume: open, models: async () => [], close() {}, snapshot: () => ({ state: 'idle' }) };
    } });
  for (const agent of ['claude', 'codex', 'agy']) t.mock.method(adapterOf(agent).native, 'load', load(agent));
  const deps = { app: { getPath: () => r.dir }, path, fs, createNativeSessions, generatedImages: {}, sessions: new Map(), nativeSpecs: new Map(), adapterOf, routing: r.store,
    claudeFirst: looks.claude.promise, codexFirst: looks.codex.promise, legacyRestoreAgent: 'codex', restorePlans: new Map(), startupErrors: new Map(), report: assert.fail,
    store: { projects: [project], warnings: [], settings: {}, findTerminal: () => ({ project, record: project }), setRestore() {} }, codexAccounts: { watch() {} },
    findProject: () => project, folderOf: () => project.path, folderHistory: async () => ({ claude: { id: NEWEST, at: 1 }, codex: { id: NEWEST, at: 1 } }),
    loadDispatchControl: () => ({ createDispatchControl: () => ({ listen: async () => ({ address: 'fixture' }), close() {} }) }), createControlTunnels: () => ({}),
    loadTeamLocator: () => ({}), loadDispatchRegistration: () => ({}), registerClaudeWorker() {}, createSdkLoader() {}, netRequest() {}, checkClaude: async () => {},
    structuredEvent() {}, send() {}, broadcast() {}, t: text => text,
    seatModelRuntimes: { claude: new Set(), codex: new Set(), agy: new Set() },
    nativeSpec: (terminalId, agent, resume) => ({ terminalId, projectId: 'p', owner: 'gui', agent,
      providerSessionId: resume && (project.restore.agent || 'codex') === agent ? project.restore.threadId : null }) };
  Object.assign(deps, createTerminalLifecycle(deps), createNativeHost(deps));
  if (chosen) assert.equal(r.choose(chosen).ok, true);
  await deps.initializeNativeSessions();
  deps.nativeSessions.reconcileLead = async (...move) => { moves.push(move); };
  t.after(() => deps.nativeSessions.close());
  registerNativeRequests(deps, (name, fn) => handlers.set(name, fn));
  return { ...r, deps, looks, opened, moves, r, project, resume: agent => handlers.get('native:resume')('p', { agent }) };
}

test('the window’s start of a saved Codex conversation opens that one though the seat of the moment is Claude’s', async t => {
  for (const found of [{ claude: READY }, { claude: READY, codex: READY }]) {
    const m = await main(t, { found });
    assert.equal(m.info().leadAgent, 'claude');
    await m.resume('claude');
    assert.deepEqual(m.opened, [['codex', SAVED]]);
  }
});

test('a lead the owner chose since starts in a new conversation, never in the folder’s newest', async t => {
  const m = await main(t, { chosen: CLAUDE });
  await m.resume('claude');
  assert.deepEqual(m.opened, [['claude', null]]);
  const same = await main(t, { chosen: CODEX });
  await same.resume('codex');
  assert.deepEqual(same.opened, [['codex', SAVED]]);
});

test('a pane that saved no conversation still continues the newest of its lead', async t => {
  const m = await main(t, { restore: { terminal: true, codex: true } });
  await m.resume('claude');
  assert.deepEqual(m.opened, [['claude', NEWEST]]);
});

test('the startup restore leaves a saved conversation on its own program, and moves it only to a lead the owner chose', async t => {
  for (const [chosen, moved] of [[undefined, 0], [CLAUDE, 1]]) {
    const m = await main(t, { chosen, restore: { terminal: true, codex: true, threadId: SAVED, nativeTransport: 'app-server' } });
    await m.deps.restoreTerminal('p');
    assert.deepEqual([m.opened, m.moves.length], [[['codex', SAVED]], moved]);
  }
});

test('the routing says which programs are still looked for and whether that may change the lead, until each first look ends', async t => {
  const m = await main(t, { found: { codex: READY }, restore: null });
  const told = () => { const { leadAgent, leadPending, looking } = m.info(); return [leadAgent, leadPending, looking]; };
  assert.deepEqual(told(), ['codex', true, ['claude']]);
  const before = m.r.told;
  m.looks.codex.resolve(); await m.looks.codex.promise;
  assert.deepEqual([told(), m.r.told], [['codex', true, ['claude']], before], 'a program that was there already is no news');
  m.looks.claude.resolve(); await m.looks.claude.promise;
  assert.deepEqual([told(), m.r.told], [['codex', undefined, undefined], before + 1], 'the window hears that it was not found');
});

test('nothing waits where both programs are known, where Claude Code leads anyway or where the owner chose the lead', async t => {
  for (const [found, chosen, looking] of [[{ claude: READY, codex: READY }, undefined, undefined], [{ claude: READY }, undefined, ['codex']],
    [{ codex: READY }, CODEX, ['claude']]]) {
    const m = await main(t, { found, chosen });
    assert.deepEqual([m.info().leadPending, m.info().looking], [undefined, looking]);
  }
});

test('a saved conversation that runs as Claude Code is found is no lead to move', async t => {
  const m = await main(t, { found: { codex: READY } }), { store } = m;
  store.launch(m.project, false, 's', { agent: 'codex', started: true });
  t.after(() => store.endSession('p', 's'));
  assert.equal(store.sessionSnapshot('p', 's').configuredLead, null);
});
