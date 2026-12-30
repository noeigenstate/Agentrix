// A lead's model that changes without anybody saving it (a newer release in its CLI's list, a CLI installed) waits for the running
// reply to end; what the owner saves applies at once. The real router, store and presentation, on a scripted CLI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

const OLD = 'gpt-6.1-sol', NEW = 'gpt-6.2-sol', NEWEST = 'gpt-6.3-sol';
const row = model => ({ model, efforts: ['low', 'high'], defaultEffort: 'high' });

async function pane(t, { kind = 'local' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-default-moves-'));
  const project = { id: 'p', path: path.join(dir, 'app'), kind };
  fs.mkdirSync(project.path);
  const f = { interrupts: 0, applied: [], moves: [], sessions: new Map(), agents: { codex: { installed: true } } };
  let stream, presentation;
  const store = f.store = new RoutingStore({ dataDir: path.join(dir, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => f.agents, report: assert.fail,
    changed: (...publication) => presentation.refreshRoutingNotes(...publication) });
  const state = value => stream.publish('session.state', { state: value, reason: null });
  const provider = { create(spec, emit) {
    const api = stream = createEventStream(spec, emit);
    f.spec = spec;
    const open = async () => { api.provider('thread'); state('idle'); return { providerSessionId: 'thread' }; };
    return { start: open, resume: open, close() {}, snapshot: api.snapshot, activity: () => ({ known: true, count: 0 }),
      async interrupt() { f.interrupts++; f.end('interrupted'); }, async applyRouting({ model }) { f.applied.push(model); } };
  } };
  f.begin = () => { stream.turn('turn'); stream.publish('turn.started', { origin: 'user', clientMessageId: 'm' }); state('running'); };
  f.end = (status = 'completed') => { stream.publish('turn.completed', { status, durationMs: 1, tokens: null }); state('idle'); };
  f.receipt = status => stream.publish('input.receipt', { clientMessageId: 'next', status });
  const router = f.router = createRouter({ settings: { get: () => ({}) }, claude: { usage: { summary: () => ({}) } }, codex: provider, emit() {},
    resolveSpec: id => ({ owner: 'gui', projectId: 'p', terminalId: id, cwd: project.path, kind, ...store.leadOptions('p', 'codex') }) });
  presentation = createSessionPresentation({ sessions: f.sessions, store: { projects: [project] }, routing: store, adapterOf, report: assert.fail, send() {},
    nativeSessions: { ...router, async reconcileLead(...move) { f.moves.push(move); } } });
  f.rest = async () => { presentation.applyHeldLeads(); await router.settled(); };
  f.save = (roles, scope = 'project') => {
    const { routing } = store.seatsInfo('p');
    assert.equal(store.setRouting(scope, scope === 'project' ? 'p' : null, { roles }, scope === 'project' ? routing.digest ?? null : null).ok, true);
    return router.settled();
  };
  t.after(async () => { store.close(); await router.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  store.observeModels('codex', [row(OLD)]);
  await router.start('pane', { agent: 'codex' });
  f.sessions.set('pane', { projectId: 'p', terminalId: 'pane', sessionId: 's', agent: 'codex', nativeStructured: true, cliActive: true, status: 'codex',
    nativeSpec: f.spec });
  return f;
}

test('a newer model that became the default by itself waits for the end of the running reply', async t => {
  const f = await pane(t);
  f.begin();
  f.store.observeModels('codex', [row(OLD), row(NEW)]);
  assert.equal(f.store.leadOptions('p', 'codex').model, NEW, 'the default moved');
  await f.rest();
  assert.deepEqual([f.interrupts, f.applied], [0, []], 'the reply goes on');
  // A message the CLI holds for its next turn is not cut off either.
  f.receipt('queued');
  f.end();
  await f.rest();
  assert.deepEqual([f.interrupts, f.applied], [0, []], 'a queued message goes first');
  f.receipt('consumed');
  await f.rest();
  assert.deepEqual([f.interrupts, f.applied], [0, [NEW]]);
  await f.rest();
  assert.deepEqual(f.applied, [NEW], 'applied once');
});

test('at rest a newer default applies at once', async t => {
  const f = await pane(t);
  f.store.observeModels('codex', [row(OLD), row(NEW)]);
  await f.router.settled();
  assert.deepEqual([f.interrupts, f.applied], [0, [NEW]]);
});

test('what the owner saves applies at once, for the project and in the template', async t => {
  for (const scope of ['project', 'template']) {
    const f = await pane(t);
    f.begin();
    await f.save({ orchestrator: { model: NEW, effort: 'high' } }, scope);
    assert.deepEqual([f.interrupts, f.applied], [1, [NEW]], scope);
  }
});

test('a save of another role leaves a waiting default waiting; one of the lead ends the wait', async t => {
  const f = await pane(t);
  f.begin();
  f.store.observeModels('codex', [row(OLD), row(NEW)]);
  await f.save({ qa: { enabled: true } });
  assert.deepEqual([f.interrupts, f.applied], [0, []]);
  await f.save({ qa: { enabled: true }, orchestrator: { model: NEW, effort: 'high' } });
  assert.deepEqual([f.interrupts, f.applied], [1, [NEW]], 'the owner chose the very model that waited');
});

test('only the newest default is applied, and one that went back leaves nothing to apply', async t => {
  const f = await pane(t);
  f.begin();
  f.store.observeModels('codex', [row(OLD), row(NEW)]);
  f.store.observeModels('codex', [row(OLD), row(NEW), row(NEWEST)]);
  f.end();
  await f.rest();
  assert.deepEqual([f.interrupts, f.applied], [0, [NEWEST]]);
  const back = await pane(t);
  back.begin();
  back.store.observeModels('codex', [row(OLD), row(NEW)]);
  back.store.observeModels('codex', [row(OLD)]);
  back.end();
  await back.rest();
  assert.deepEqual([back.interrupts, back.applied], [0, []]);
});

test('a lead whose default CLI changed by itself moves only once its reply has ended', async t => {
  const f = await pane(t);
  f.store.launch({ id: 'p', path: f.store.getProjects()[0].path }, false, 's', { agent: 'codex', started: true });
  t.after(() => f.store.endSession('p', 's'));
  f.begin();
  f.agents = { ...f.agents, claude: { installed: true } };
  f.store.agentsChanged();
  assert.equal(f.store.leadAgent('p'), 'claude', 'the default lead moved to the CLI just installed');
  await f.rest();
  assert.deepEqual(f.moves, []);
  f.end();
  await f.rest();
  assert.deepEqual(f.moves, [['p', new Set(['pane'])]]);
});

test('main looks after waiting leads and new model lists with every state it tells', () => {
  const tree = syntax('electron/main.cjs');
  const [check] = nodes(tree, node => ts.isPropertyAssignment(node) && node.name.getText(tree) === 'checkLeadStates');
  assert.deepEqual(nodes(check, node => ts.isCallExpression(node)).map(node => node.expression.getText(tree)),
    ['checkLeadPresence', 'applyHeldLeads', 'routing?.readNewLists']);
});
