require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createTeamEdits } = require('../electron/features/routing/team-edit.cjs');
const { createDispatchControl, requestControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { positionOf } = require('../electron/shared/positions.mjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');

const reader = (name, more) => ({ enabled: true, name, definition: { description: 'Read it.', access: 'read' }, ...more });
const team = { developer: { enabled: true, model: 'sonnet', effort: 'high' }, reviewer: { enabled: true, model: 'opus', effort: 'max' },
  'x-role-1': reader('甲', { model: 'gpt-6.1-sol', effort: 'low' }), 'x-role-2': reader('乙', { model: 'sonnet', effort: 'medium' }) };
const efforts = ['low', 'medium', 'high'];
const MODELS = [{ model: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol', supportedReasoningEfforts: efforts, defaultReasoningEffort: 'medium' },
  { model: 'gpt-6.1-luna', displayName: 'GPT-6.1 Luna', supportedReasoningEfforts: efforts, defaultReasoningEffort: 'medium' },
  { model: 'claude-opus-5-6', displayName: 'Opus 5.6', supportedEffortLevels: [...efforts, 'max'] }, { model: 'claude-opus-5-5', displayName: 'Opus 5.5', supportedEffortLevels: efforts }];

// A real settings store and real changes of it under a conversation that keeps its lines in a map.
function setup(t, roles = team, more) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-discussion-'))), dataDir = path.join(root, 'profile');
  const project = { id: 'p', name: 'Local', kind: 'local', path: path.join(root, 'project'), terminals: [{ id: 'r' }] };
  const ssh = { id: 's', kind: 'ssh', name: 'Remote', path: '/srv/app' };
  fs.mkdirSync(project.path);
  const f = { root, project, ssh, lines: new Map(), agents: { claude: { installed: true }, codex: { installed: true } }, file: path.join(project.path, '.agentrix/routing.json') };
  f.store = new RoutingStore({ dataDir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [project, ssh],
    getAgents: () => f.agents, getModels: () => MODELS, report: assert.fail, positionOf: (id, terminal) => id === 'p' ? positionOf(project, terminal) : null });
  const edits = createTeamEdits({ dataDir, routing: () => f.store, calls: () => [], pendingChecks: () => [], decisions: { stand() {}, clear() {} },
    sessionOf: () => null, wakeLead: () => assert.fail('no wake'), report: assert.fail, rooms: { teamHolds: () => true,
      teamOrigin: () => ({ segmentId: 's', speaker: { kind: 'agent', role: 'lead' } }),
      async teamChange(_project, _terminal, { block }) { f.lines.set(block.changeId, block); return true; } } });
  t.after(() => { f.store.close(); return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  f.save = (next, extra) => f.store.setRouting('project', 'p', { conductor: true, roles: next, ...extra }, f.store.seatsInfo('p').routing.digest);
  f.edit = payload => edits.edit({ terminalId: 'p' }, project, payload);
  f.set = fields => f.edit({ action: 'discussion', ...fields });
  f.undo = id => edits.answer('p', 'p', id, 'undo');
  f.setting = () => f.store.seatsInfo('p').config.discussion;
  f.plan = fields => f.store.planDiscussion('p', fields);
  f.rows = fields => { const { people, refused } = f.plan(fields); assert.equal(refused, undefined); return people.map(({ seat, model, effort }) => `${seat} ${model} ${effort}`); };
  f.refused = (fields, words) => { const answer = f.plan(fields); assert.deepEqual(Object.keys(answer), ['refused']); assert.match(answer.refused, words); };
  if (roles) assert.equal(f.save(roles, more).ok, true);
  return f;
}

test('without a word three researchers are the read-only members in team order, each on its own model and depth', t => {
  const f = setup(t);
  assert.deepEqual(f.plan({}).people, [{ seat: 'reviewer', agent: 'claude', model: 'opus', effort: 'max' },
    { seat: 'x-role-1', agent: 'codex', model: 'gpt-6.1-sol', effort: 'low' }, { seat: 'x-role-2', agent: 'claude', model: 'sonnet', effort: 'medium' }]);
  assert.deepEqual(f.rows({ count: 5, members: ['x-role-2', 'x-role-1'] }).map(row => row.split(' ')[0]), ['x-role-2', 'x-role-1', 'x-role-2', 'x-role-1', 'x-role-2']);
  assert.equal(f.rows({ count: 12 }).length, 12);
});

test('a model is found by id or shown name, holds for everyone or for its count, at its default depth or the member’s own', t => {
  const f = setup(t);
  assert.deepEqual(f.rows({ models: [{ model: 'GPT-6.1 Sol' }] }), ['reviewer gpt-6.1-sol medium', 'x-role-1 gpt-6.1-sol low', 'x-role-2 gpt-6.1-sol medium']);
  assert.deepEqual(f.rows({ models: [{ model: 'luna', effort: 'High', count: 1 }, { model: 'opus 5.6', count: 3 }] }),
    ['reviewer gpt-6.1-luna high', 'x-role-1 claude-opus-5-6 high', 'x-role-2 claude-opus-5-6 high', 'reviewer claude-opus-5-6 max']);
  assert.deepEqual(f.rows({ count: 2, models: [{ model: 'Opus' }] }), ['reviewer opus max', 'x-role-1 opus high'], 'an id of the list, whatever else it could mean');
});

test('a model that is not found, fits several, cannot run here or lacks the depth is named, with what is possible', t => {
  const f = setup(t);
  f.refused({ models: [{ model: 'banana' }] }, /no model "banana".*gpt-6\.1-luna/);
  f.refused({ models: [{ model: 'gpt 6.1' }] }, /"gpt 6\.1" fits several models: gpt-6\.1-sol, gpt-6\.1-luna\./);
  f.refused({ models: [{ model: 'luna', effort: 'max' }] }, /gpt-6\.1-luna has no effort "max"\. It has: low, medium, high/);
  f.agents = { ...f.agents, codex: { installed: false } };
  f.refused({ models: [{ model: 'luna' }] }, /gpt-6\.1-luna cannot run here: Codex is not installed\./);
  f.refused({}, /x-role-1.*Codex is not installed/);
  f.agents = { ...f.agents, codex: { installed: true } };
  f.store.modelCatalog.fail('codex', 'auth_required');
  f.refused({ members: ['x-role-1'] }, /Codex is not signed in/);
  assert.equal(f.rows({ members: ['x-role-2'] }).length, 3, 'nobody else is held back');
});

test('numbers out of range or that do not add up are refused, and so is a member who is unknown, off, a lead or may write', t => {
  const f = setup(t, { ...team, 'x-role-3': reader('丙', { enabled: false }) });
  for (const count of [0, 1, 13]) f.refused({ count }, /count is the number of researchers, 2 to 12/);
  f.refused({ count: 4, models: [{ model: 'opus', count: 2 }, { model: 'luna', count: 1 }] }, /add up to 3, not to count 4/);
  f.refused({ models: [{ model: 'opus', count: 2 }, { model: 'luna' }] }, /each one needs a count/);
  f.refused({ models: [{ model: 'opus', count: 1 }] }, /add up to 1.*2 to 12/);
  f.refused({ models: [] }, /models lists 1 to 12/);
  f.refused({ count: 3, members: ['reviewer', 'x-role-1', 'x-role-2', 'reviewer'] }, /4 members are named for 3 researchers/);
  f.refused({ members: ['nobody'] }, /no member "nobody".*reviewer, x-role-1, x-role-2/);
  f.refused({ members: ['x-role-3'] }, /x-role-3 is switched off/);
  f.refused({ members: ['developer'] }, /developer may change files/);
  f.refused({ members: ['orchestrator'] }, /orchestrator is the lead/);
  assert.equal(f.save({ developer: team.developer }).ok, true);
  f.refused({}, /no read-only member.*edit_team/);
  assert.equal(f.save(team, { conductor: false }).ok, true);
  f.refused({}, /Conductor mode is off/);
  assert.match(f.store.planDiscussion('s', {}).refused, /SSH/);
});

test('the setting fills what the call leaves out, and the call wins', async t => {
  const f = setup(t);
  assert.equal((await f.set({ count: 5, members: ['x-role-1', 'reviewer'], models: [{ model: 'Opus 5.6', count: 2 }, { model: 'luna', effort: 'low', count: 3 }] })).state, 'done');
  assert.deepEqual(f.setting(), { count: 5, members: ['x-role-1', 'reviewer'], models: [{ model: 'claude-opus-5-6', count: 2 }, { model: 'gpt-6.1-luna', effort: 'low', count: 3 }] });
  assert.deepEqual(f.rows({}).map(row => row.split(' ').slice(0, 2).join(' ')), ['x-role-1 claude-opus-5-6', 'reviewer claude-opus-5-6',
    'x-role-1 gpt-6.1-luna', 'reviewer gpt-6.1-luna', 'x-role-1 gpt-6.1-luna']);
  assert.deepEqual(f.rows({ count: 2, models: [{ model: 'sonnet' }] }), ['x-role-1 sonnet high', 'reviewer sonnet high']);
  assert.equal(f.rows({ models: [{ model: 'sonnet', count: 4 }] }).length, 4);
});

const SHARES = [{ model: 'claude-opus-5-6', count: 2 }, { model: 'claude-opus-5-5', count: 3 }];
const unused = words => `Not used from the project's discussion setting, which stays as it is: ${words}.`;

test('shares of the setting for another number than the call names are left aside and said so; one model for everyone still applies', async t => {
  const four = ['x-role-3', 'x-role-2', 'x-role-1', 'reviewer'], f = setup(t, { ...team, 'x-role-3': reader('丙', { model: 'opus', effort: 'low' }) });
  await f.set({ models: SHARES });
  const own = ['x-role-3 opus low', 'x-role-2 sonnet medium', 'x-role-1 gpt-6.1-sol low', 'reviewer opus max'], note = number => unused(`the model shares, which add up to 5, not to ${number}`);
  assert.deepEqual([f.rows({ members: four }), f.plan({ members: four }).note], [own, note(4)]);
  assert.deepEqual([f.rows({ count: 2 }), f.plan({ count: 2 }).note], [['reviewer opus max', 'x-role-1 gpt-6.1-sol low'], note(2)]);
  assert.deepEqual(f.setting(), { models: SHARES }, 'the setting stays');
  for (const fields of [{}, { count: 5 }, { members: ['reviewer'] }]) {
    assert.deepEqual([f.plan(fields).note, f.plan(fields).people.map(person => person.model)], [undefined, SHARES.flatMap(({ model, count }) => Array(count).fill(model))]);
  }
  assert.equal(f.plan({ count: 2, models: [{ model: 'luna' }] }).note, undefined, 'models of the call replace the shares');
  f.refused({ count: 4, models: [{ model: 'opus', count: 3 }] }, /add up to 3, not to count 4/);
  await f.set({ models: [{ model: 'luna', effort: 'low' }] });
  assert.deepEqual([f.rows({ members: four }), f.plan({ members: four }).note], [four.map(id => `${id} gpt-6.1-luna low`), undefined]);
});

test('members and models of the setting that cannot take part now are left aside and said so; the same ones named in the call are refused', async t => {
  const f = setup(t), seats = fields => f.rows(fields).map(row => row.split(' ')[0]), saved = { members: ['x-role-1', 'x-role-2', 'reviewer'] };
  const away = ids => unused(`${ids}, who cannot take part now`), save = change => assert.equal(f.save({ ...team, ...change }, { discussion: saved }).ok, true);
  save({ 'x-role-2': { ...team['x-role-2'], enabled: false } });
  assert.deepEqual([seats({}), f.plan({}).note, f.setting()], [['x-role-1', 'reviewer'], away('x-role-2'), saved]);
  assert.deepEqual([seats({ members: ['reviewer', 'x-role-1'] }), f.plan({ members: ['reviewer', 'x-role-1'] }).note], [['reviewer', 'x-role-1'], undefined]);
  f.refused({ members: ['x-role-2'] }, /x-role-2 is switched off/);
  save({ 'x-role-2': reader('乙', { model: 'sonnet', effort: 'medium', definition: { description: 'Write it.', access: 'scoped' } }) });
  assert.deepEqual([seats({ count: 4 }), f.plan({}).note], [['x-role-1', 'reviewer', 'x-role-1', 'reviewer'], away('x-role-2')]);
  save({});
  f.agents = { ...f.agents, codex: { installed: false } };
  assert.deepEqual([seats({}), f.plan({}).note], [['x-role-2', 'reviewer'], away('x-role-1')]);
  assert.deepEqual([seats({ models: [{ model: 'sonnet' }] }), f.plan({ models: [{ model: 'sonnet' }] }).note], [saved.members, undefined], 'a missing CLI holds back no run on another');
  f.refused({ members: ['x-role-1'] }, /x-role-1.*Codex is not installed/);
  assert.equal(f.save(team, { discussion: { members: ['x-role-2', 'reviewer'], models: [{ model: 'claude-opus-5-6', count: 1 }, { model: 'gpt-6.1-luna', count: 3 }] } }).ok, true);
  assert.deepEqual([f.rows({}), f.plan({}).note], [['x-role-2 sonnet medium', 'reviewer opus max', 'x-role-2 sonnet medium', 'reviewer opus max'], unused('the models, which cannot all run now')]);
});

test('a setting with no member left who can take part gives way to the read-only members of the team', t => {
  const f = setup(t);
  assert.equal(f.save({ ...team, 'x-role-3': reader('丙', { enabled: false }) }, { discussion: { count: 2, members: ['x-role-3'] } }).ok, true);
  assert.deepEqual(f.rows({}), ['reviewer opus max', 'x-role-1 gpt-6.1-sol low']);
  assert.match(f.plan({}).note, /x-role-3, who cannot take part now/);
});

test('two or more members named without a number all take part, in the call as in the setting; one alone leaves the number to the next level', async t => {
  const four = ['x-role-3', 'x-role-2', 'x-role-1', 'reviewer'], f = setup(t, { ...team, 'x-role-3': reader('丙', { model: 'opus', effort: 'low' }) });
  const seats = fields => f.rows(fields).map(row => row.split(' ')[0]);
  assert.deepEqual([seats({ members: four }), seats({ members: four.slice(0, 2) }), seats({ members: ['reviewer'] })], [four, four.slice(0, 2), Array(3).fill('reviewer')]);
  assert.equal(seats({ members: four.slice(0, 2), models: [{ model: 'opus', count: 3 }] }).length, 3, 'the shares named beside them win');
  f.refused({ count: 3, members: four }, /4 members are named for 3 researchers/);
  f.refused({ members: four, models: [{ model: 'opus', count: 3 }] }, /4 members are named for 3 researchers/);
  assert.equal((await f.set({ members: four })).state, 'done');
  assert.deepEqual([f.setting(), seats({}), seats({ members: ['reviewer'] })], [{ members: four }, four, Array(4).fill('reviewer')]);
  assert.match((await f.set({ count: 3 })).refused, /4 members are named for 3 researchers/);
  assert.equal((await f.set({ count: 5 })).state, 'done');
  assert.deepEqual([seats({}), seats({ members: four.slice(0, 2) })], [[...four, 'x-role-3'], four.slice(0, 2)], 'members of the call go before the number of the setting');
});

test('edit_team sets, clears and undoes the setting, and refuses what cannot hold', async t => {
  const f = setup(t), refused = async (fields, words) => assert.match((await f.set(fields)).refused, words);
  const first = await f.set({ count: 5 }), second = await f.set({ models: [{ model: 'luna' }] });
  assert.deepEqual([first.discussion, second.discussion, first.role], [{ count: 5 }, { count: 5, models: [{ model: 'gpt-6.1-luna' }] }, undefined]);
  assert.deepEqual([f.lines.get(first.changeId).action, f.lines.get(first.changeId).undoable], ['discussion', true]);
  await assert.rejects(f.undo(first.changeId), /讨论设置后来又改过/);
  await f.undo(second.changeId);
  assert.deepEqual([f.setting(), f.lines.get(second.changeId).state], [{ count: 5 }, 'undone']);
  await refused({}, /needs count, members or models/);
  await refused({ count: 5 }, /Nothing to change/);
  await refused({ role: 'qa' }, /takes no role/);
  await refused({ models: [{ model: 'opus', count: 3 }] }, /add up to 3, not to count 5.*null clears/);
  await refused({ models: [{ model: 'banana' }] }, /no model "banana"/);
  await refused({ models: [{ model: 'luna', effort: 'max' }] }, /has no effort "max"/);
  await refused({ members: ['developer'] }, /may change files/);
  const cleared = await f.set({ count: null });
  assert.deepEqual([cleared.discussion, f.setting(), 'discussion' in JSON.parse(fs.readFileSync(f.file, 'utf8'))], [null, undefined, false]);
  await f.undo(cleared.changeId);
  assert.deepEqual(f.setting(), { count: 5 });
  // The same setting set again by the owner is the owner's.
  const third = await f.set({ count: 6 });
  for (const count of [7, 6]) assert.equal(f.save(team, { discussion: { count } }).ok, true);
  await assert.rejects(f.undo(third.changeId), /讨论设置后来又改过/);
});

test('a deleted member leaves the setting and is back in it with an undo', async t => {
  const f = setup(t);
  await f.set({ count: 4, members: ['x-role-1', 'x-role-2'] });
  const gone = await f.edit({ action: 'remove', role: 'x-role-1' });
  assert.deepEqual(f.setting(), { count: 4, members: ['x-role-2'] });
  const last = await f.edit({ action: 'remove', role: 'x-role-2' });
  assert.deepEqual(f.setting(), { count: 4 });
  for (const { changeId } of [last, gone]) await f.undo(changeId);
  assert.deepEqual(f.setting(), { count: 4, members: ['x-role-1', 'x-role-2'] });
});

test('a save that does not name the setting keeps it; the template, SSH and an older file have none', t => {
  const f = setup(t), older = fs.readFileSync(f.file, 'utf8');
  assert.equal('discussion' in JSON.parse(older), false);
  f.store.planDiscussion('p', {});
  assert.equal(fs.readFileSync(f.file, 'utf8'), older, 'never rewritten by a read');
  assert.equal(f.save(team, { discussion: { count: 5 } }).ok, true);
  assert.equal(f.save(team).ok, true, 'the window as it is today');
  assert.deepEqual(f.setting(), { count: 5 });
  const bad = f.save(team, { discussion: { count: 50 } });
  assert.deepEqual([bad.ok, bad.code], [false, 'invalid-discussion']);
  assert.match(bad.message, /2 to 12/);
  assert.equal(f.save(team, { discussion: null }).ok, true);
  assert.equal(f.setting(), undefined);
  assert.equal(f.store.setRouting('template', null, { conductor: true, roles: {}, discussion: { count: 5 } }, null).ok, true);
  assert.equal(f.store.setRouting('project', 's', { conductor: true, roles: {}, discussion: { count: 5 } }, null).ok, true);
  assert.deepEqual([f.store.seatsInfo(null).template.discussion, f.store.seatsInfo('s').config.discussion], [undefined, undefined]);
});

test('a setting edited in the file waits for the owner, who sees it; one that cannot hold is left out and named', t => {
  const f = setup(t), write = discussion => fs.writeFileSync(f.file, JSON.stringify({ ...JSON.parse(fs.readFileSync(f.file, 'utf8')), discussion }));
  write({ count: 4 });
  const { state, review, digest } = f.store.seatsInfo('p', null, true).routing;
  assert.deepEqual([state, review.discussion, f.setting(), f.plan({}).people.length], ['pending', { before: null, after: { count: 4 } }, undefined, 3]);
  assert.equal(f.store.resolveRouting('p', 'apply', digest).ok, true);
  assert.equal(f.plan({}).people.length, 4);
  write({ count: 50 });
  const odd = f.store.seatsInfo('p', null, true).routing;
  assert.deepEqual([odd.error, odd.review.config.discussion], [undefined, undefined]);
  assert.match(odd.review.ignored.join(), /discussion: count is/);
});

test('the pane decides who may ask: a single lead and the Researcher, never the manager, a role, SSH or a lead without conductor mode', async t => {
  const f = setup(t), sessions = new Map(), files = {};
  const control = createDispatchControl({ async resolveRun(registration) {
    const result = await resolveRegistration({ sessions, store: { findTerminal: () => ({ project: f.project }) }, routing: f.store,
      locateTeam: async () => ({ status: 'outside_git' }) }, registration);
    if (result.lead) result.lead.planDiscussion = payload => f.store.planDiscussion(result.lead.project.id, payload);
    return result;
  } });
  t.after(() => control.close());
  const { address } = await control.listen();
  for (const id of ['p', 'r']) {
    const session = { projectId: 'p', terminalId: id, agent: 'claude', cliActive: true, sessionKey: randomUUID(), controlCapability: randomUUID() };
    sessions.set(id, session);
    files[id] = path.join(f.root, `pane-${id}.json`);
    fs.writeFileSync(files[id], JSON.stringify({ projectId: id, sessionKey: session.sessionKey, controlAddress: address, controlCapability: session.controlCapability }), { mode: 0o600 });
  }
  const ask = (id, payload = {}, registration = { leadControl: true }) => requestControl(files[id], { cwd: f.project.path, ...registration }, 'discussion.plan', payload);
  assert.equal((await ask('p', { count: 2, models: [{ model: 'luna', effort: 'low' }] })).people.length, 2);
  assert.match((await ask('p', { count: 40 })).refused, /2 to 12/);
  for (const payload of [{ question: 'Why?' }, { count: '3' }, { members: [1] }, { models: [{ model: 'opus', seat: 'qa' }] }]) await assert.rejects(ask('p', payload), /unsupported_request/);
  await assert.rejects(ask('p', {}, { runId: randomUUID(), agent: 'claude', allow: [], readOnly: true }), /unsupported_request/, 'a role of the team');
  f.project.positions = { researcher: 'r', manager: 'p' };
  assert.equal((await ask('r')).people.length, 3);
  assert.match((await ask('p')).refused, /Only the Researcher/);
  delete f.project.positions;
  assert.equal(f.save(team, { conductor: false }).ok, true);
  await assert.rejects(ask('p'), error => error.category === 'dispatch.conductor_off');
  f.project.kind = 'ssh';
  await assert.rejects(ask('p'), error => error.category === 'dispatch.remote_project');
});

test('main’s own control binds the plan to the project of the pane that asked', async t => {
  const f = setup(t), asked = [];
  let resolveRun;
  const session = { projectId: 'p', agent: 'claude', cliActive: true };
  for (const agent of ['claude', 'codex', 'agy']) t.mock.method(adapterOf(agent).native, 'load', async () => () => ({ facts: () => [], usage: { summary: () => ({}) }, close() {} }));
  const deps = { app: { getPath: () => f.root }, path, adapterOf, createNativeSessions, generatedImages: {}, sessions: new Map([['r', session]]), nativeSpecs: new Map(), routing: f.store,
    store: { projects: [f.project], warnings: [], findTerminal: () => ({ project: f.project, record: {} }), setRestore() {} }, codexAccounts: { watch() {} },
    loadDispatchControl: () => ({ createDispatchControl(options) { ({ resolveRun } = options); return { listen: async () => ({ address: 'fixture' }), close() {} }; } }),
    loadTeamLocator: () => ({}), loadDispatchRegistration: () => ({ resolveRegistration: async (_deps, { projectId }) => { asked.push(projectId); return { lead: { project: f.project } }; } }),
    registerClaudeWorker() {}, createSdkLoader() {}, netRequest() {}, checkClaude: async () => {}, structuredEvent() {}, send() {}, report: assert.fail };
  Object.assign(deps, createNativeHost(deps));
  t.after(async () => { await deps.nativeSessions?.close?.(); await deps.claudeRuntime?.close?.(); });
  await deps.initializeNativeSessions();
  const { lead } = await resolveRun({ leadControl: true, projectId: 'r' });
  assert.deepEqual([asked, lead.planDiscussion({ count: 2 })], [['r'], f.plan({ count: 2 })]);
  assert.equal(lead.planDiscussion({ count: 2 }).people.length, 2);
});
