require('./fixtures/team-isolation.cjs');
// The seat file of a running conductor never refuses a role for a check that has not run, has failed or is out of date.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentsManager } = require('../electron/agents.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { liveSeatMap } = require('../electron/features/agents/call-seat.cjs');
const { argumentsOf } = require('../integration/dispatch.cjs');
const { ts, syntax, nodes } = require('./helpers/source-syntax.cjs');

const GUIDE_FILE = path.join(__dirname, '../resources/routing/model-routing.md');
const TEAM = {
  claude: { seat: 'reviewer', model: 'claude-opus-5-6', effort: 'xhigh' },
  agy: { seat: 'designer', model: 'gemini-4-neon', effort: 'xhigh' },
  codex: { seat: 'developer', model: 'gpt-6.2-sol', effort: 'xhigh' },
};
const PROVIDERS = Object.keys(TEAM);
const READY = { claude: { terminal: { version: '2.1.400' } }, agy: { installed: true, version: '1.0.0' }, codex: { file: '/bin/codex', version: '1.0.0' } };
const MISSING = { claude: { reason: 'not_found' }, agy: { installed: false }, codex: { reason: 'not_found' } };
const OUTDATED = { claude: { reason: 'too_old' }, agy: { installed: true, reason: 'too_old' }, codex: { file: '/bin/codex', reason: 'too_old' } };
const CHECKING = { claude: { incomplete: false }, agy: { installed: null }, codex: { reason: 'not_found', scan: 'running' } };
const config = () => ({ conductor: true, roles: { orchestrator: { model: 'opus', effort: 'high' },
  ...Object.fromEntries(Object.values(TEAM).map(({ seat, ...choice }) => [seat, { enabled: true, ...choice }])) } });
const rowsOf = agent => [{ model: TEAM[agent].model, efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' }];

// One project of `kind` whose team is saved in `scope`, with its conductor's seat file rewritten by every publication as main does.
function fixture(t, { kind = 'local', scope = 'project', found = READY, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-seat-publish-')), bootstrap = path.join(root, 'boot.json');
  const project = kind === 'ssh' ? { id: 'p', kind, ssh: 'dev@host', path: '/srv/app' } : { id: 'p', path: path.join(root, 'app') };
  if (kind !== 'ssh') fs.mkdirSync(project.path);
  const f = { found: { ...found }, publications: 0, bootstrap };
  let store;
  const agents = f.agents = new AgentsManager({ env: {}, onChange: () => store?.agentsChanged(),
    claude: () => f.found.claude, codex: () => f.found.codex, agy: () => f.found.agy });
  store = f.store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: GUIDE_FILE, getProjects: () => [project],
    getAgents: () => agents.getState(), report: assert.fail,
    changed: () => { f.publications++; updateDispatchSeats(bootstrap, store.dispatchSeats(project.id)); }, ...options });
  t.after(async () => { store.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  assert.equal(store.setRouting(scope, scope === 'project' ? project.id : null, config(), null).ok, true);
  f.publications = 0;
  return f;
}

// The start itself reads the file: the helper takes the seat's exact model and depth, or throws the refusal.
const start = (f, agent) => argumentsOf([agent, '--role', 'review', '--title', 'T', '--seat', TEAM[agent].seat, '--cwd', os.tmpdir(),
  '--brief', 'b.md', '--out', 'o.md', ...(agent === 'claude' ? ['--permission', 'plan'] : ['--read-only'])], { AGENTRIX_BOOTSTRAP: f.bootstrap });
function assertStarts(f, kind, tag) {
  const seats = liveSeatMap(f.bootstrap);
  for (const agent of PROVIDERS) {
    const { seat, model, effort } = TEAM[agent];
    assert.deepEqual([seats[seat].model, seats[seat].effort, seats[seat].unavailable], [model, effort, undefined], `${tag}: ${agent}`);
    // An SSH role card lives on the server, so there the file itself is the whole check.
    if (kind === 'local') assert.deepEqual([start(f, agent).model, start(f, agent).effort], [model, effort], `${tag}: ${agent} starts`);
  }
}

for (const scope of ['project', 'template']) {
  test(`local ${scope} team: no install state in the seat file refuses a start; the program itself answers`, t => {
    for (const [tag, found] of Object.entries({ READY, MISSING, OUTDATED, CHECKING })) assertStarts(fixture(t, { scope, found }), 'local', tag);
  });

  test(`SSH ${scope} team: roles start before the server was asked, after a lost link and after recovery`, async t => {
    let answer = async () => { throw new Error('link down'); };
    const f = fixture(t, { kind: 'ssh', scope, found: MISSING, readRemoteModels: (_id, agent) => answer(agent), checkRemote: (_id, agent) => answer(agent) });
    assertStarts(f, 'ssh', 'never asked');
    assert.equal(f.store.seatsInfo('p').cliStates.agy, 'unknown', 'the window still says it is checking');
    const info = await f.store.refreshSeats('p');
    assert.deepEqual(Object.keys(info.remoteRefusals).sort(), [...PROVIDERS].sort(), 'the window says why the read failed');
    assertStarts(f, 'ssh', 'link down');
    answer = async agent => rowsOf(agent);
    assert.deepEqual((await f.store.refreshSeats('p')).remoteRefusals, {});
    assertStarts(f, 'ssh', 'recovered');
  });
}

test('a CLI state that really changed is published once and drops that CLI’s old read error; anything else publishes nothing', t => {
  for (const agent of PROVIDERS) for (const before of [MISSING, OUTDATED]) {
    const f = fixture(t, { found: { ...READY, [agent]: before[agent] } }), other = PROVIDERS.find(id => id !== agent);
    f.store.modelCatalog.fail(agent, before === MISSING ? 'cli_required' : 'cli_outdated');
    f.store.modelCatalog.fail(other, 'auth_required');
    f.publications = 0;
    f.agents.message = 'installing'; f.agents.changed(); f.agents.changed();
    assert.equal(f.publications, 0, `${agent}: progress is no change`);
    f.found[agent] = READY[agent]; f.agents.changed();
    assert.equal(f.publications, 1, `${agent}: published once`);
    assert.deepEqual(f.store.seatsInfo('p').catalogErrors, { [other]: 'auth_required' });
    assert.equal(f.store.seatsInfo('p').cliStates[agent], 'ready');
    f.agents.changed();
    assert.equal(f.publications, 1, `${agent}: no repeat`);
    f.found[agent] = MISSING[agent]; f.agents.changed();
    assert.equal(f.publications, 2, `${agent}: a removal is a change too`);
  }
  const closed = fixture(t); closed.store.close();
  closed.found.codex = MISSING.codex; closed.agents.changed();
  assert.equal(closed.publications, 0, 'a closed store publishes nothing');
});

test('a depth is refused only by a list that was read, and a later failed read does not take that back', async t => {
  for (const agent of PROVIDERS) {
    let finish;
    const f = fixture(t, { modelProbes: { [agent]: () => new Promise((_, reject) => { finish = reject; }) } }), { seat, model } = TEAM[agent];
    const refusal = () => f.store.dispatchSeats('p')[seat].unavailable;
    f.store.observeModels(agent, [{ model }]);
    assert.equal(refusal(), undefined, `${agent}: a list without depths confirms nothing`);
    f.store.observeModels(agent, [{ model, efforts: ['low', 'high'], defaultEffort: 'high' }]);
    assert.match(liveSeatMap(f.bootstrap)[seat].unavailable, /does not support effort "xhigh"/);
    assert.throws(() => start(f, agent), /cannot start with .* at xhigh/);
    const reading = f.store.modelCatalog.refresh('manual');
    assert.match(refusal(), /does not support effort/, `${agent}: still loading`);
    await Promise.resolve();
    finish(new Error('failed')); await reading;
    assert.match(refusal(), /does not support effort/, `${agent}: failed read`);
    f.store.modelCatalog.fail(agent, 'auth_required');
    assert.match(refusal(), /does not support effort/, `${agent}: signed out`);
    assert.equal(f.store.seatsInfo('p').issues.filter(issue => issue.slot === seat).at(-1).code, 'effort-unsupported', 'the window still says it');
    f.store.observeModels(agent, rowsOf(agent));
    assert.equal(refusal(), undefined, `${agent}: a new list names the depth`);
  }
});

test('main tells the routing store of every change of the CLIs, after the window', () => {
  const tree = syntax('electron/main.cjs');
  const [manager] = nodes(tree, node => ts.isNewExpression(node) && node.expression.getText(tree) === 'AgentsManager');
  const onChange = manager.arguments.flatMap(item => item.properties ?? []).find(item => item.name?.getText(tree) === 'onChange');
  const calls = nodes(onChange, node => ts.isCallExpression(node)).map(node => node.expression.getText(tree));
  assert.deepEqual(calls, ['send', 'routing?.agentsChanged']);
});
