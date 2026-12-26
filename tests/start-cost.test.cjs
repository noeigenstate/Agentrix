const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentsManager, onPath } = require('../electron/agents.cjs');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { registerRoutingIpc } = require('../electron/features/routing/ipc.cjs');
const { createMemberAvailability, withMemberPresence } = require('../electron/features/native-session/member-availability.cjs');

const windows = process.platform === 'win32', command = name => windows ? `${name}.cmd` : name;
const add = (folder, name) => fs.writeFileSync(path.join(folder, command(name)), '', { mode: 0o755 });

// The window's question over the real IPC handler, store, agents' state and member presence; npm is in the last of ten PATH folders.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-start-cost-'));
  const folders = Array.from({ length: 10 }, (_, index) => path.join(root, `bin${index}`));
  const local = { id: 'p1', name: 'Local', path: path.join(root, 'local') };
  const remote = { id: 'r1', name: 'Remote', kind: 'ssh', path: '/srv/app', ssh: { host: 'host' } };
  for (const folder of [...folders, path.join(local.path, '.agentrix')]) fs.mkdirSync(folder, { recursive: true });
  for (const name of ['npm', 'claude']) add(folders.at(-1), name);
  const env = { [windows ? 'Path' : 'PATH']: folders.join(windows ? ';' : ':'), HOME: root };
  const agents = new AgentsManager({ env }), projects = [local, remote], leads = new Map(), server = { error: null };
  // Files written now count as settled for a clock that runs ahead.
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => projects, getAgents: () => agents.cliStates(), seatSession: id => leads.get(id) ?? null, now: () => Date.now() + 10_000,
    checkRemote: async () => { if (server.error) throw server.error; }, report: assert.fail });
  t.after(async () => { store.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const availability = createMemberAvailability({ getAgents: () => agents, getRouting: () => store }), handlers = new Map();
  registerRoutingIpc({ handle: (name, fn) => handlers.set(name, fn), routing: store, memberPresence: (info, projectId, terminalId) =>
    withMemberPresence(info, projects.find(item => item.id === projectId), terminalId, new Map(), availability.presence) });
  const ask = (projectId = 'p1', terminalId = null) => handlers.get('routing:seats')(projectId, terminalId);
  return { store, agents, folders, env, local, leads, server, ask, handlers, file: path.join(local.path, '.agentrix', 'routing.json') };
}
const leadOn = (projectId, model) => ({ projectId, sessionId: 's1', confirmedLead: { agent: 'claude', model, effort: 'high', fast: false } });
const document = roles => JSON.stringify({ format: 'agentrix-routing', version: 2, roles });

test('twenty questions of the window build one answer, the same one, and never look for npm', t => {
  const { store, agents, leads, ask, env } = fixture(t);
  leads.set('t1', leadOn('p1', 'claude-opus-5'));
  leads.set('t2', leadOn('p1', 'claude-sonnet-5'));
  const built = t.mock.method(store, 'seatsInfoWithContext'), stats = t.mock.method(fs, 'statSync');
  const npmStats = () => stats.mock.calls.filter(call => /^npm(\.|$)/.test(path.basename(String(call.arguments[0])))).length;
  // What every check of npm read before: all of PATH up to it.
  const [[name, folders]] = Object.entries(env);
  assert.equal(onPath('npm', { [name]: folders + path.delimiter }), true, 'the same folders, asked for the first time');
  const walk = npmStats();
  assert.equal(walk, windows ? 38 : 10);
  const count = before => {
    // Without a stamp every question reads and builds its answer, as the window's did.
    const stamp = before && t.mock.method(store, 'seatsCacheStamp', () => null);
    for (const mock of [built, stats]) mock.mock.resetCalls();
    const answers = Array.from({ length: 20 }, (_, index) => ask('p1', [null, 't1', 't2', 'gone'][index % 4]));
    if (stamp) stamp.mock.restore();
    return { answers, built: built.mock.callCount(), npm: npmStats() };
  };
  const before = count(true);
  ask();
  const after = count(false);
  t.diagnostic(`answers built ${before.built} -> ${after.built}; files read for npm ${after.npm}`);
  assert.deepEqual([before.built, after.built], [20, 0], 'the last answer still stands');
  assert.deepEqual([before.npm, after.npm], [0, 0], 'no seat answer needs npm');
  assert.deepEqual(after.answers, before.answers);
  assert.deepEqual(after.answers.slice(0, 4).map(info => info.current?.[info.lead].model), [undefined, 'claude-opus-5', 'claude-sonnet-5', undefined]);
  agents.getState();
  stats.mock.resetCalls();
  assert.equal(agents.getState().npm, true, 'the settings page still asks');
  assert.equal(npmStats(), 1, 'one file instead of every folder of PATH');
});

test('a save, a file edit, a deletion, an install, a read list and another lead show in the very next answer', t => {
  const { store, folders, leads, ask, handlers, file } = fixture(t);
  assert.equal(ask().routing.notice, undefined);
  assert.equal(store.setRouting('project', 'p1', { conductor: true, roles: { designer: { enabled: true } } }, null).ok, true);
  assert.deepEqual([ask().conductor, ask().routing.state], [true, 'trusted']);
  fs.writeFileSync(file, document({ architect: { enabled: true } }));
  assert.equal(ask().routing.state, 'pending');
  assert.ok(ask().routing.review);
  assert.equal(store.seatsInfo('p1').routing.review, undefined, 'only the window reads the review');
  fs.rmSync(file);
  assert.equal(ask().routing.notice, 'file-deleted');
  assert.equal(ask().installed.codex, false);
  add(folders[3], 'codex');
  assert.equal(ask().installed.codex, true);
  store.observeModels('claude', [{ value: 'claude-opus-9', displayName: 'Opus 9', supportedEffortLevels: ['high'] }]);
  assert.ok(ask().catalog.some(row => row.model === 'claude-opus-9'));
  for (const model of ['claude-opus-5', 'claude-sonnet-5']) {
    leads.set('t1', leadOn('p1', model));
    const info = ask('p1', 't1');
    assert.equal(info.current[info.lead].model, model);
  }
  assert.equal(handlers.get('routing:seats')(null, null).config, null, 'the template is a question of its own');
});

test('a deletion is told to the window also when only team chat saw the file', t => {
  const { store, ask, file } = fixture(t);
  assert.equal(ask().routing.notice, undefined);
  fs.writeFileSync(file, document({ architect: { enabled: true } }));
  store.seatsInfo('p1');
  fs.rmSync(file);
  assert.equal(ask().routing.notice, 'file-deleted');
});

test('an SSH project shows its server’s new answer and its open channel’s team at once', async t => {
  const { store, leads, server, ask, handlers } = fixture(t);
  assert.equal(ask('r1').installed.claude, true);
  server.error = Object.assign(new Error('Claude Code is missing.'), { code: 'claude_cli_required' });
  assert.equal((await handlers.get('routing:refresh')('r1', null, 'manual')).installed.claude, false);
  assert.equal(ask('r1').remoteRefusals.claude, 'Claude Code is missing.');
  const applied = { conductor: true, effective: { designer: { model: 'claude-opus-5' } }, roles: [{ id: 'designer', enabled: true }] };
  leads.set('t9', { ...leadOn('r1', 'claude-opus-5'), appliedRouting: applied });
  const info = ask('r1', 't9');
  assert.deepEqual([info.conductor, info.current.designer.model, info.currentRoles.map(role => role.id)], [true, 'claude-opus-5', ['designer']]);
  assert.equal(ask('r1').conductor, false, 'one conversation’s team is not the project’s');
  assert.equal(store.seatsInfo('p1').conductor, false);
});

test('a command on PATH is checked by its file, and an install, removal or other PATH shows at once', t => {
  const { folders, env } = fixture(t), name = 'codex';
  assert.equal(onPath(name, env), false);
  add(folders[5], name);
  assert.equal(onPath(name, env), true);
  assert.equal(onPath(name, { PATH: folders[0] }), false);
  add(folders[7], name);
  fs.rmSync(path.join(folders[5], command(name)));
  assert.equal(onPath(name, env), true, 'the next one on PATH');
  fs.rmSync(path.join(folders[7], command(name)));
  assert.equal(onPath(name, env), false);
});
