const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createTeamEdits } = require('../electron/features/routing/team-edit.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { createOwnerDecisions } = require('../electron/app/owner-decisions.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { isNoticeText } = require('../electron/features/agents/lead-runs.cjs');
const { editTeamTool } = require('../electron/features/team/edit-team.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');

// A real settings store and a real record file under a conversation that keeps its team lines in a map.
function setup(t, roles = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-team-edit-'))), dataDir = path.join(root, 'profile');
  const project = { id: 'p', name: 'Local', kind: 'local', path: path.join(root, 'project'), terminals: [{ id: 'pane' }] }, ssh = { id: 'ssh', kind: 'ssh', name: 'Remote', path: '/srv/app' };
  fs.mkdirSync(project.path);
  const h = { root, project, ssh, session: { terminalId: 'pane' }, open: true, shows: true, calls: [], lines: new Map(), errors: [], published: () => {},
    segments: ['s'], sessions: new Map(), wakes: [], flashes: 0, checks: [] };
  h.wake = (_terminal, _project, notice) => { h.wakes.push(notice); };
  h.openStore = () => { h.store?.close(); h.store = new RoutingStore({ dataDir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [project, ssh],
    getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }), report: error => h.errors.push(error),
    changed: () => h.published() }); };
  h.openStore();
  h.restart = () => {
    h.decisions = createOwnerDecisions({ window: { isDestroyed: () => false, isFocused: () => false, flashFrame: on => { if (on) h.flashes++; } } });
    h.edits = createTeamEdits({ dataDir, routing: () => h.store, calls: () => h.calls, pendingChecks: () => h.checks, translate: text => 'T:' + text,
    decisions: h.decisions, sessionOf: id => h.sessions.get(id), wakeLead: (...args) => h.wake(...args),
    report: error => h.errors.push(error), rooms: {
      teamOrigin() { if (!h.open) throw new Error('项目或窗格已关闭。'); return { segmentId: 's', speaker: { kind: 'agent', role: 'lead' } }; },
      teamHolds: (_project, _terminal, segment) => h.open && h.segments.includes(segment),
      async teamChange(_project, _terminal, { at, block }) { if (h.shows) h.lines.set(block.changeId, { at, ...block }); return h.shows; },
    } }); };
  h.restart();
  t.after(async () => { h.store.close(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  h.save = next => assert.equal(h.store.setRouting('project', 'p', { conductor: true, roles: next }, h.store.seatsInfo('p').routing.digest).ok, true);
  h.role = id => h.store.seatsInfo('p').roles.find(role => role.id === id);
  h.roles = () => h.store.seatsInfo('p').config.roles;
  h.edit = payload => h.edits.edit(h.session, project, payload);
  h.answer = (id, choice) => h.edits.answer('p', 'pane', id, choice);
  h.file = path.join(project.path, '.agentrix/routing.json');
  h.recordFile = path.join(dataDir, 'routing/team-changes.json');
  h.records = () => JSON.parse(fs.readFileSync(h.recordFile, 'utf8')).changes;
  // The app dies right after `act` saved the settings: the lines and the record stay as they were at that moment.
  h.crash = async act => {
    let left;
    h.published = () => { left ??= [fs.readFileSync(h.recordFile, 'utf8'), new Map(h.lines)]; };
    await act();
    h.published = () => {};
    fs.writeFileSync(h.recordFile, left[0]);
    h.lines = left[1];
    h.restart();
  };
  // The app dies at the save itself: before it, or once it is whole (`after`). What is on disk stays as it was at that moment.
  h.dies = async (act, after = false) => {
    const { setRouting } = h.store;
    h.store.setRouting = function (...args) { if (args[4]?.check || after) { const saved = setRouting.apply(this, args); if (args[4]?.check) return saved; } throw new Error('crash'); };
    await assert.rejects(act(), /crash/);
    h.store.setRouting = setRouting;
    h.restart();
  };
  // The app dies inside the save: the settings and their trust are written, the project's file is not. `opened` runs before the next start settles it.
  h.torn = async (act, opened = () => {}) => {
    const { renameSync } = fs, files = [h.recordFile, h.store.optionsFile];
    let left;
    fs.renameSync = (from, to) => { if (path.basename(to) !== path.basename(h.file)) return renameSync(from, to); left = files.map(file => fs.readFileSync(file)); throw new Error('crash'); };
    try { await act().catch(() => {}); } finally { fs.renameSync = renameSync; }
    files.forEach((file, index) => fs.writeFileSync(file, left[index]));
    h.openStore();
    opened();
    h.restart();
    h.edits.showQuestions();
  };
  h.template = more => assert.equal(h.store.setRouting('template', null, { conductor: true, roles: { developer: { ...developer }, ...more } },
    h.store.seatsInfo(null).savedDigests.template).ok, true);
  h.access = id => h.role(id).definition.access;
  if (roles) h.save({ developer: { enabled: true, model: 'sonnet', effort: 'high' }, ...roles });
  return h;
}
const developer = { enabled: true, model: 'sonnet', effort: 'high' };
const create = { action: 'create', name: '翻译', description: 'Translate the texts.' };

test('the lead creates, changes, enables, switches off and removes roles in a turn without a message of the owner, and each can be undone after a restart', async t => {
  const h = setup(t);
  const made = await h.edit(create), seat = made.role.seat;
  const changed = await h.edit({ action: 'change', role: seat, description: 'Translate all texts.' });
  const gone = await h.edit({ action: 'remove', role: seat }), on = await h.edit({ action: 'enable', role: 'qa' });
  const off = await h.edit({ action: 'disable', role: 'developer' });
  assert.deepEqual([made, changed, gone, on, off].map(({ state, changeId }) => [state, h.lines.get(changeId)?.undoable]), Array(5).fill(['done', true]));
  assert.equal(h.role('developer').enabled, false, 'one the owner switched on');
  h.restart();
  for (const { changeId } of [gone, off]) await h.answer(changeId, 'undo');
  assert.deepEqual([h.role(seat).name, h.role('developer').enabled, h.lines.get(off.changeId).state], ['翻译', true, 'undone']);
  assert.match((await h.edit({ action: 'disable', role: 'orchestrator' })).refused, /lead's own seat/);
  const { description } = editTeamTool((name, text, properties) => ({ name, description: text, inputSchema: { properties } }), () => true).tool;
  assert.match(description, /Works in any turn\. .*\(new: scoped\)/);
  assert.doesNotMatch(description, /disable only/);
});

test('a brand-new role may change files without asking; a copy has what its source has now: more waits for the owner', async t => {
  const h = setup(t);
  const state = async payload => (await h.edit(payload)).state;
  const fresh = await h.edit({ ...create, access: 'scoped' });
  assert.deepEqual([fresh.state, h.access(fresh.role.seat)], ['done', 'scoped']);
  assert.equal((await h.edit({ ...create, name: '校对' })).role.access, 'read', 'unless asked for');
  assert.equal(await state({ ...create, name: '全能', access: 'all' }), 'asking');
  assert.equal(await state({ action: 'change', role: 'x-role-2', access: 'scoped' }), 'asking', 'an existing one');
  const copy = await h.edit({ action: 'create', name: '开发二', from: 'developer' }), { seat } = copy.role;
  assert.deepEqual([copy.state, copy.role.access], ['done', 'scoped']);
  assert.equal(await state({ action: 'change', role: seat, access: 'read' }), 'done');
  assert.equal((await h.edit({ action: 'create', name: '开发三', from: seat })).role.access, 'read', 'what the source has now');
  assert.equal(await state({ action: 'create', name: '开发四', from: seat, access: 'scoped' }), 'asking', 'a copy of a reader');
  assert.equal(await state({ action: 'create', name: '开发五', from: 'developer', access: 'all' }), 'asking');
  assert.equal(await state({ action: 'remove', role: seat }), 'done');
  const again = await h.edit({ action: 'create', name: '开发二', from: 'developer' });
  assert.deepEqual([again.state, again.role.seat, h.access(seat)], ['done', seat, 'scoped'], 'new, though a reader had its name and seat id');
});

test('full access for a new role always waits for the owner, also under a removed one’s name or seat id and after a restart', async t => {
  const h = setup(t), all = { ...create, access: 'all' }, first = await h.edit(all), { seat } = first.role;
  await h.answer(first.changeId, 'allow');
  assert.equal((await h.edit({ action: 'create', name: '翻译二', from: seat })).state, 'asking', 'a copy of one that has it');
  assert.equal((await h.edit({ action: 'remove', role: seat })).state, 'done');
  h.restart();
  const byId = await h.edit({ ...all, name: '校对' }), byName = await h.edit({ ...all, from: 'developer' });
  h.restart();
  assert.deepEqual([byId, byName].map(({ state, role }) => [state, role.seat, h.role(role.seat)]), [['asking', seat, undefined], ['asking', 'x-developer-1', undefined]]);
  await h.answer(byId.changeId, 'allow');
  await h.answer(byName.changeId, 'decline');
  assert.deepEqual([h.role(seat).name, h.access(seat), h.role('x-developer-1')], ['校对', 'all', undefined]);
});

test('an undo of a removal restores the role exactly, and while a new one has its seat id says which to undo first', async t => {
  const h = setup(t), config = () => h.store.seatsInfo('p').config, { role: { seat } } = await h.edit({ ...create, access: 'scoped', model: 'opus' });
  await h.edit({ ...create, name: '后来' });
  const whole = config(), gone = await h.edit({ action: 'remove', role: seat }), next = await h.edit({ ...create, name: '校对' });
  assert.equal(next.role.seat, seat);
  h.restart();
  await assert.rejects(h.answer(gone.changeId, 'undo'), /^Error: 请先撤销新建的角色“校对”/);
  assert.deepEqual([h.role(seat).name, h.lines.get(gone.changeId).state], ['校对', 'done']);
  for (const { changeId } of [next, gone]) await h.answer(changeId, 'undo');
  assert.deepEqual(config(), whole);
});

test('access to everything, or wider than before, waits for the owner; narrower does not', async t => {
  const h = setup(t);
  const all = await h.edit({ ...create, access: 'all' });
  assert.deepEqual([all.state, all.role.access, h.role(all.role.seat), h.lines.get(all.changeId).state], ['asking', 'all', undefined, 'asking']);
  assert.deepEqual(await h.answer(all.changeId, 'allow'), undefined);
  assert.equal(h.role(all.role.seat).definition.access, 'all');
  assert.equal((await h.edit({ action: 'change', role: all.role.seat, access: 'read' })).state, 'done');
  const wider = await h.edit({ action: 'change', role: all.role.seat, access: 'scoped' });
  assert.equal(wider.state, 'asking');
  await h.answer(wider.changeId, 'decline');
  assert.deepEqual([h.lines.get(wider.changeId).state, h.role(all.role.seat).definition.access], ['declined', 'read']);
  await assert.rejects(h.answer(wider.changeId, 'allow'), /已经处理过/);
  h.save({ 'x-boss-1': { name: '全能', definition: { description: 'All.', access: 'all' }, enabled: false } });
  assert.equal((await h.edit({ action: 'enable', role: 'x-boss-1' })).state, 'asking', 'switching on a role with full access asks too');
});

test('the lead’s own seat, unknown roles, foreign fields, library names and an SSH project are refused in words', async t => {
  const h = setup(t);
  const refused = async (payload, words) => assert.match((await h.edit(payload)).refused, words);
  await refused({ action: 'change', role: 'orchestrator', model: 'opus' }, /lead's own seat/);
  await refused({ ...create, from: 'orchestrator' }, /lead's own seat/);
  await refused({ action: 'enable', role: 'nobody' }, /no role "nobody".*developer.*qa \(off\)/);
  await refused({ action: 'enable', role: 'qa', project: 'other' }, /takes no project/);
  await refused({ action: 'change', role: 'developer', name: '别名' }, /name cannot change/);
  await refused({ action: 'remove', role: 'developer' }, /Use disable/);
  await refused({ action: 'enable', role: 'developer' }, /already: start it/);
  await refused({ ...create, name: '开发' }, /name is taken/);
  await refused({ ...create, name: '一二三四五六七八九十一二三' }, /1 to 12/);
  assert.match((await h.edits.edit(h.session, h.ssh, create)).refused, /SSH project/);
  assert.deepEqual([h.lines.size, Object.keys(h.roles())], [0, ['developer']]);
});

test('a role takes the model the settings give it, and only a model and depth they accept', async t => {
  const h = setup(t);
  const plain = await h.edit(create);
  assert.deepEqual([plain.role.model, plain.role.effort, h.roles()[plain.role.seat].model], ['sonnet', 'high', undefined], 'inherited, not written down');
  const copy = await h.edit({ action: 'create', name: '开发二', from: 'developer', effort: 'low' });
  assert.deepEqual([copy.role.access, copy.role.effort, h.role(copy.role.seat).from], ['scoped', 'low', 'developer']);
  assert.match((await h.edit({ action: 'change', role: 'developer', effort: 'banana' })).refused, /no effort "banana"\. It has: .*high/);
  assert.match((await h.edit({ action: 'change', role: 'developer', model: 'two words' })).refused, /not a model id/);
  assert.match((await h.edit({ action: 'change', role: 'developer', model: 'default' })).refused, /not a model/);
  assert.equal((await h.edit({ action: 'change', role: 'developer', model: 'opus' })).role.model, 'opus');
});

test('an undo takes back that role alone, once, and only while it is as the change left it', async t => {
  const h = setup(t);
  const made = await h.edit({ action: 'change', role: 'developer', model: 'opus' });
  await h.edit({ action: 'enable', role: 'qa' });
  await h.answer(made.changeId, 'undo');
  assert.deepEqual([h.role('developer') && h.roles().developer.model, h.role('qa').enabled, h.lines.get(made.changeId).state], ['sonnet', true, 'undone']);
  h.save({ ...h.roles(), developer: { enabled: true, model: 'opus', effort: 'high' } });
  await h.answer(made.changeId, 'undo');
  assert.equal(h.roles().developer.model, 'opus', 'a second click undoes nothing more');
  const removed = await h.edit(create), gone = await h.edit({ action: 'remove', role: removed.role.seat });
  await assert.rejects(h.answer(removed.changeId, 'undo'), /后来又改过/);
  await h.answer(gone.changeId, 'undo');
  assert.equal(h.role(removed.role.seat).name, '翻译');
});

test('a role with a member at work is neither switched off nor removed, nor is its creation undone', async t => {
  const h = setup(t);
  const { changeId, role } = await h.edit(create);
  h.calls = [{ dispatch: true, seat: role.seat + '#2' }, { dispatch: true, seat: 'developer/frontend' }, { dispatch: true, seat: 'qa', done: true }];
  assert.match((await h.edit({ action: 'remove', role: role.seat })).refused, /member at work/);
  assert.match((await h.edit({ action: 'disable', role: 'developer' })).refused, /member at work/);
  await assert.rejects(h.answer(changeId, 'undo'), /正在干活/);
  h.calls = [];
  assert.equal((await h.edit({ action: 'remove', role: role.seat })).state, 'done');
});

test('two changes at once both hold, and an edit of the owner made meanwhile is never overwritten', async t => {
  const h = setup(t);
  await Promise.all([h.edit({ action: 'enable', role: 'qa' }), h.edit(create)]);
  assert.deepEqual([h.role('qa').enabled, h.role('x-role-1').name], [true, '翻译']);
  const asks = await h.edit({ action: 'change', role: 'x-role-1', access: 'all' });
  h.save({ ...h.roles(), 'x-role-1': { ...h.roles()['x-role-1'], name: '校对' }, architect: { enabled: true } });
  await h.answer(asks.changeId, 'allow');
  const { state, reason } = h.lines.get(asks.changeId);
  assert.deepEqual([state, reason, h.role('x-role-1').name, h.role('x-role-1').definition.access], ['failed', 'T:团队设置已经变了。', '校对', 'read']);
  // The owner's save lands between the lead's read and its write.
  const { setRouting } = h.store;
  h.store.setRouting = function (...args) { h.store.setRouting = setRouting; h.save({ developer: { enabled: true, model: 'opus', effort: 'high' } }); return setRouting.apply(this, args); };
  assert.match((await h.edit({ action: 'enable', role: 'security' })).refused, /changed at this moment/);
  assert.deepEqual([h.roles().developer.model, h.role('security').enabled], ['opus', false]);
});

test('a question outlives a restart and other edits of the owner, and a double click applies it once', async t => {
  const h = setup(t);
  const { changeId, role } = await h.edit({ ...create, access: 'all' }), { at } = h.lines.get(changeId);
  h.save({ ...h.roles(), architect: { enabled: true, model: 'opus', effort: 'high' } });
  h.restart();
  await Promise.all([h.answer(changeId, 'allow'), h.answer(changeId, 'allow')]);
  assert.deepEqual([h.roles().architect.model, Object.keys(h.roles()).filter(id => id.startsWith('x-')), h.lines.get(changeId).at], ['opus', [role.seat], at]);
  h.restart();
  await h.answer(changeId, 'undo');
  assert.equal(h.role(role.seat), undefined);
  await assert.rejects(h.edits.answer('p', 'other-pane', changeId, 'undo'), /找不到/);
});

test('an unreadable or unreviewed team file refuses a change and leaves a question open', async t => {
  const h = setup(t);
  const { changeId } = await h.edit({ ...create, access: 'all' }), good = fs.readFileSync(h.file, 'utf8');
  for (const text of ['{ broken', good.replace('sonnet', 'opus')]) {
    fs.writeFileSync(h.file, text);
    assert.match((await h.edit({ action: 'enable', role: 'qa' })).refused, /not reviewed, or cannot be read/);
    await assert.rejects(h.answer(changeId, 'allow'), /团队设置文件/);
    assert.equal(fs.readFileSync(h.file, 'utf8'), text);
  }
  fs.writeFileSync(h.file, good);
  await h.answer(changeId, 'allow');
  assert.equal(h.lines.get(changeId).state, 'done');
});

test('a closed conversation gets no answer applied, and a change it cannot show is taken back', async t => {
  const h = setup(t);
  const { changeId, role } = await h.edit({ ...create, access: 'all' });
  h.open = false;
  await assert.rejects(h.answer(changeId, 'allow'), /已关闭/);
  assert.match((await h.edit({ action: 'enable', role: 'qa' })).refused, /conversation is closed/);
  h.open = true;
  h.shows = false;
  assert.match((await h.edit({ action: 'enable', role: 'qa' })).refused, /nothing was changed/);
  assert.deepEqual([h.role(role.seat), h.role('qa').enabled], [undefined, false]);
});

// The lead's real tools over the real control channel, in a pane whose signed run list main reads. engine: what start_role launches with.
async function connect(t, h, engine) {
  const bootstrap = path.join(h.root, 'pane.json');
  const session = Object.assign(h.session, { projectId: 'p', agent: 'claude', cliActive: true, sessionKey: randomUUID(), controlCapability: randomUUID(), bootstrapFile: bootstrap });
  h.sessions.set('pane', session);
  const control = createDispatchControl({ async resolveRun(registration) {
    const result = await resolveRegistration({ sessions: h.sessions, store: { findTerminal: () => ({ project: h.project }) },
      routing: h.store, locateTeam: async () => ({ status: 'outside_git' }) }, registration);
    if (result.lead) result.lead.editTeam = payload => h.edits.edit(session, result.lead.project, payload);
    return result;
  } });
  t.after(() => control.close());
  const { address } = await control.listen();
  const endpoint = { projectId: 'pane', projectPath: h.project.path, sessionKey: session.sessionKey, controlAddress: address, controlCapability: session.controlCapability };
  fs.writeFileSync(bootstrap, JSON.stringify(endpoint), { mode: 0o600 });
  updateBootstrapMode(bootstrap, true);
  // What main does on every publication (session-presentation.cjs refreshRoutingNotes).
  h.published = () => updateDispatchSeats(bootstrap, h.store.dispatchSeats('p'));
  h.published();
  return { bootstrap, endpoint, runs: path.join(h.root, 'lead-runs-pane.json'),
    open: ({ ssh = false, env } = {}) => createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap, ...env }, cwd: h.project.path, tempRoot: h.root, projectFacts: () => '', ssh, engine }) };
}
const task = seat => ({ seat, title: 'Check', brief: 'Check it.', readOnly: true });

test('edit_team reaches main over the lead’s own channel, and the role it enabled starts in the same turn', async t => {
  const h = setup(t), started = [];
  const { bootstrap, open } = await connect(t, h, async args => { started.push(args[args.indexOf('--seat') + 1]); throw new Error('engine reached'); });
  const { tools, list } = open();
  assert.ok(list().some(tool => tool.name === 'edit_team'));
  await assert.rejects(tools.start_role(task('qa')), /not an enabled role/);
  const { state, role } = await tools.edit_team({ action: 'enable', role: 'qa' });
  assert.deepEqual([state, role.seat, role.enabled], ['done', 'qa', true]);
  await assert.rejects(tools.start_role(task('qa')), /engine reached/);
  await assert.rejects(tools.edit_team({ action: 'change', role: 'orchestrator', effort: 'low' }), /lead's own seat/);
  await assert.rejects(tools.edit_team({ action: 'rename', role: 'qa' }), /Invalid edit_team arguments/);
  assert.equal(open({ ssh: true }).tools.edit_team, undefined, 'a lead on a server has no such tool');
  assert.deepEqual(started, ['qa']);
  updateBootstrapMode(bootstrap, false);
  await assert.rejects(tools.edit_team({ action: 'enable', role: 'qa' }), /Conductor mode is off/);
});

test('only the project’s own conductor conversation changes the team', async t => {
  const h = setup(t), { bootstrap, endpoint, open } = await connect(t, h, async () => {});
  await assert.rejects(open({ env: { AGENTRIX_RUN_ID: randomUUID() } }).tools.edit_team(create), /Conductor mode is off/, 'a role of the team');
  const { tools } = open();
  fs.writeFileSync(bootstrap, JSON.stringify({ ...endpoint, controlCapability: randomUUID() }), { mode: 0o600 });
  assert.equal((await tools.edit_team(create)).available, false, 'another conversation');
  fs.writeFileSync(bootstrap, JSON.stringify(endpoint), { mode: 0o600 });
  const roles = h.roles();
  assert.equal(h.store.setRouting('project', 'p', { conductor: false, roles }, h.store.seatsInfo('p').routing.digest).ok, true);
  assert.equal((await tools.edit_team(create)).available, false, 'conductor mode is off in main');
  assert.deepEqual([h.roles(), h.lines.size], [roles, 0]);
});

test('a start and a removal at the same moment never both win: the run list and the team decide', async t => {
  const h = setup(t), id = randomUUID(), hooks = {};
  const lead = await connect(t, h, async (args, { beforeLaunch, onEvent }) => {
    await hooks.before?.();
    await beforeLaunch(id, {});
    onEvent({ type: 'dispatch.detached', id });
  });
  const off = () => h.edit({ action: 'disable', role: 'qa' }), { tools } = lead.open();
  await h.edit({ action: 'enable', role: 'qa' });
  // The removal is saved before the run is listed: the start gives way.
  hooks.before = async () => assert.equal((await off()).state, 'done');
  await assert.rejects(tools.start_role(task('qa')), /qa is no longer an enabled role/);
  await h.edit({ action: 'enable', role: 'qa' });
  delete hooks.before;
  // Listed, and no call has reported in yet: starting or waiting for room.
  const before = fs.readFileSync(lead.runs);
  await tools.start_role(task('qa'));
  const listed = fs.readFileSync(lead.runs), lines = h.lines.size;
  assert.match((await off()).refused, /member at work/);
  // Listed between the removal's look at the list and its save: the removal is taken back.
  fs.writeFileSync(lead.runs, before);
  const { setRouting } = h.store;
  h.store.setRouting = function (...args) { if (!args[4]?.check) fs.writeFileSync(lead.runs, listed); return setRouting.apply(this, args); };
  assert.match((await off()).refused, /at this moment/);
  h.store.setRouting = setRouting;
  assert.deepEqual([h.role('qa').enabled, h.lines.size, h.records().length], [true, lines, lines]);
  // Its end reached main before the list says so.
  h.calls = [{ id: `dispatch:${id}`, dispatch: true, seat: 'qa', done: true }];
  assert.equal((await off()).state, 'done');
});

test('a member whose handback has a pending risk check stays, and so does the last checker while any is pending', async t => {
  const h = setup(t, { qa: { enabled: true }, reviewer: { enabled: true } }), { role: { seat } } = await h.edit(create);
  const refused = async (payload, words) => assert.match((await h.edit(payload)).refused, words);
  h.checks = [{ id: 'run-1', seat: seat + '#2' }];
  await refused({ action: 'remove', role: seat }, /risk check.*pending.*run-1.*waive_check/);
  const checkers = h.store.seatsInfo('p').fresh;
  assert.ok(checkers.includes('reviewer'));
  for (const id of checkers.slice(1)) assert.equal((await h.edit({ action: 'disable', role: id })).state, 'done', 'another checker is left');
  await refused({ action: 'disable', role: checkers[0] }, /last role that checks.*run-1/);
  h.checks = [{ id: 'run-2', seat: null }];
  await refused({ action: 'disable', role: 'developer' }, /risk check.*run-2/);
  h.checks = null;
  await refused({ action: 'disable', role: 'developer' }, /risk checks cannot be read/);
  // The owner's own save in the team window is not held back.
  h.checks = [{ id: 'run-1', seat }];
  h.save({ developer });
  assert.deepEqual([h.role(seat), h.store.seatsInfo('p').fresh], [undefined, []]);
});

const shownKey = h => h.decisions.get('pane')?.id ?? null, keyOf = ({ changeId }) => `terminal:team-change:${changeId}`;

test('an open question marks the project until it is answered or its conversation is gone, and flashes the taskbar once', async t => {
  const h = setup(t);
  const first = await h.edit({ ...create, access: 'all' });
  assert.deepEqual([shownKey(h), h.decisions.get('pane').speaker.role, h.flashes], [keyOf(first), 'lead', 1]);
  const second = await h.edit({ action: 'change', role: 'developer', access: 'all' });
  assert.deepEqual([shownKey(h), h.flashes], [keyOf(second), 2]);
  await h.answer(second.changeId, 'decline');
  assert.equal(shownKey(h), keyOf(first), 'the other one still waits');
  h.restart();
  assert.equal(shownKey(h), null);
  h.edits.showQuestions();
  assert.equal(shownKey(h), keyOf(first), 'there again after a restart');
  // A later question of the lead, or of a role, stays when this one is answered.
  h.decisions.observe(h.project, 'pane', { key: 'native:r:1', at: Date.now() + 1000, text: '@主人 选哪个？', speaker: { role: 'lead' } });
  await h.answer(first.changeId, 'allow');
  assert.equal(shownKey(h), 'native:r:1');
  h.decisions.clear('pane');
  const third = await h.edit({ ...create, name: '校对', access: 'all' });
  h.segments = ['other'];
  h.edits.showQuestions('pane');
  assert.equal(shownKey(h), null, 'a new conversation has no part in it');
  h.segments = ['s', 'later'];
  h.edits.showQuestions('pane');
  assert.equal(shownKey(h), keyOf(third));
  await h.answer(third.changeId, 'decline');
  const last = await h.edit({ action: 'change', role: 'developer', access: 'all' });
  h.save({ ...h.roles(), developer: { enabled: true, model: 'opus', effort: 'high' } });
  h.flashes = 0;
  await h.answer(last.changeId, 'allow');
  assert.deepEqual([h.lines.get(last.changeId).state, shownKey(h), h.flashes], ['failed', null, 0]);
});

test('an owner message, a stopped session and a lead switch leave the question up without a new flash; a closed pane does not', async t => {
  const h = setup(t), project = h.project;
  h.sessions.set('pane', { terminalId: 'pane', projectId: 'p', nativeStructured: true, nativeRuntimeSessionId: 'r' });
  const host = createNativeHost({ sessions: h.sessions, routing: h.store, report: assert.ifError, store: { findTerminal: () => ({ project, record: {} }) },
    structuredEvent() {}, showTeamQuestions: id => h.edits.showQuestions(id) });
  // The host's tracker is the one kept for its sessions.
  h.decisions = require('../electron/app/owner-decisions.cjs').ownerDecisionsOf(h.sessions);
  const { decisions } = h;
  h.edits = createTeamEdits({ dataDir: path.join(h.root, 'profile'), routing: () => h.store, calls: () => [], decisions,
    sessionOf: id => h.sessions.get(id), wakeLead() {}, rooms: { teamOrigin: () => ({ segmentId: 's', speaker: { kind: 'agent', role: 'lead' } }),
      teamHolds: () => h.open, teamChange: async () => true } });
  const asked = await h.edit({ ...create, access: 'all' }), router = host.nativeRouterOptions(null, {}, {});
  decisions.bindHost({ window: { isDestroyed: () => false, isFocused: () => false, flashFrame: () => assert.fail('no background callback flashes') } });
  const state = (name, more) => router.changed('pane', { type: 'session.state', payload: { state: name }, runtimeSessionId: 'r', ...more });
  router.onOwnerReply('pane', {});
  assert.equal(shownKey(h), keyOf(asked), 'words to the lead do not answer it');
  for (const name of ['running', 'disconnected', 'idle']) { state(name); assert.equal(shownKey(h), keyOf(asked), name); }
  assert.equal(decisions.observe(null, 'pane', { key: 'native:r:0', at: 1, text: '@主人 选哪个？' }), true);
  router.onOwnerReply('pane', {});
  state('disconnected');
  assert.equal(decisions.observe(null, 'pane', { key: 'native:r:0', at: 1, text: '@主人 选哪个？' }), false, 'answered: a lost link does not bring it back');
  router.changed('pane', { type: 'switch.updated', payload: { fromAgent: 'claude', toAgent: 'codex', phase: 'preparing' }, runtimeSessionId: 'r' });
  assert.equal(shownKey(h), keyOf(asked));
  router.onOwnerReply('pane', { forget: true });
  assert.equal(shownKey(h), null, '/new');
  h.sessions.delete('pane');
  state('stopped');
  assert.equal(shownKey(h), null, 'a closed pane');
});

test('the lead is woken once by each answer, in one sentence Agentrix knows as its own; an undo never wakes it', async t => {
  const h = setup(t), ask = more => h.edit({ ...create, access: 'all', ...more });
  const yes = await ask(), no = await ask({ name: '校对' }), late = await h.edit({ action: 'change', role: 'developer', access: 'all' });
  assert.equal(h.wakes.length, 0);
  await h.answer(yes.changeId, 'allow');
  await h.answer(yes.changeId, 'allow');
  await h.answer(no.changeId, 'decline');
  h.save({ ...h.roles(), developer: { enabled: true, model: 'opus', effort: 'high' } });
  await h.answer(late.changeId, 'allow');
  assert.equal(h.lines.get(late.changeId).state, 'failed');
  const told = new Map(h.wakes.map(notice => [notice.key, notice.text]));
  assert.deepEqual([...told.keys()], [yes, no, late].map(({ changeId }) => `team-change:${changeId}`));
  for (const text of told.values()) assert.ok(isNoticeText(text), text);
  const words = ({ changeId }) => told.get(`team-change:${changeId}`);
  assert.match(words(yes), new RegExp(`the owner allowed your change of role ${yes.role.seat}\\b.*go on with what they asked`));
  assert.match(words(no), new RegExp(`did not allow your change of role ${no.role.seat}\\b.*go on with what they asked`));
  assert.match(words(late), /role developer\b.*settings had changed.*nothing was saved/);
  // Told only once the lead took it: a restart before that sends it again, one after it does not.
  h.wakes.find(notice => notice.key.endsWith(no.changeId)).taken();
  h.wakes.find(notice => notice.key.endsWith(late.changeId)).taken();
  h.wakes = [];
  h.restart();
  h.edits.tell('pane');
  assert.deepEqual(h.wakes.map(notice => notice.key), [`team-change:${yes.changeId}`]);
  const [held] = h.wakes;
  assert.equal(held.expired(), false);
  h.wakes = [];
  await h.answer(yes.changeId, 'undo');
  assert.deepEqual([held.expired(), h.wakes], [true, []], 'what was undone meanwhile is not told as allowed');
  const { changeId } = await h.edit({ ...create, access: 'all' });
  h.segments = ['other'];
  await h.answer(changeId, 'decline');
  assert.deepEqual(h.wakes, [], 'another conversation is not told');
});

// The lead's own session under the real host, whose sends and receipts the test holds.
function leadSession(h, conversation) {
  const { project, store: routing } = h, sent = [], marked = new Set(), receipts = new Map();
  const sessionId = randomUUID(), spec = { agent: 'claude', kind: 'local', projectId: 'p', terminalId: 'pane', runtimeSessionId: 'r', sessionId, model: 'opus', effort: 'high' };
  const deps = { sessions: h.sessions, routing, adapterOf, randomUUID, report: assert.ifError, directory: h.root, nativeSpecs: new Map(),
    store: { projects: [project], findTerminal: () => ({ project, record: {} }) }, structuredEvent() {}, scheduleState() {},
    roomHost: { claimNote: (...args) => presentation.claimModeNote(...args) }, hasRoleNotice: (_id, { id }) => marked.has(id), markRoleNotice: (_id, { id }) => marked.add(id),
    nativeSessions: { switchState: () => ({ phase: 'stable' }),
      async send(_id, _runtime, message, source) { sent.push({ ...message, source }); return { clientMessageId: message.clientMessageId, status: 'queued' }; } } };
  const presentation = createSessionPresentation(deps), host = createNativeHost(deps), router = host.nativeRouterOptions(null, {}, {});
  routing.launch(project, false, sessionId, { agent: 'claude', started: true, spec });
  h.session = { terminalId: 'pane', projectId: 'p', agent: 'claude', sessionId, nativeStructured: true, cliActive: true, nativeSpec: spec, nativeRuntimeSessionId: 'r' };
  h.sessions.set('pane', h.session);
  router.bindRouting(spec, conversation, true, (id, receipt) => { receipts.set(id, receipt); return status => { if (status !== 'queued') receipt(status); }; });
  h.wake = (id, ...args) => h.waking = host.deliverSystemNotice(h.sessions.get(id), ...args);
  return { host, sent,
    take(id) {
      receipts.get(id)?.('consumed');
      host.roleInputEvent(h.session, { type: 'input.receipt', payload: { clientMessageId: id, status: 'consumed' } });
    },
    owner() { const note = router.claimRoomNote('p', 'pane', spec); note?.receipt?.('consumed'); return note?.text; } };
}

test('a busy lead hears the answer at its next turn, no note repeats it, and an undo comes with the owner’s next message', async t => {
  const h = setup(t), lead = leadSession(h, 'thread');
  assert.equal(lead.owner(), undefined);
  const asked = await h.edit({ ...create, access: 'all' });
  await h.answer(asked.changeId, 'allow');
  await h.waking;
  assert.deepEqual(lead.sent.map(message => message.source), ['system'], 'no message of the owner, so no owner turn');
  assert.equal(lead.owner(), undefined, 'queued: the note does not run ahead of it');
  h.edits.tell('pane');
  await h.waking;
  assert.equal(lead.sent.length, 1);
  lead.take(lead.sent[0].clientMessageId);
  h.edits.tell('pane');
  assert.deepEqual([lead.sent.length, lead.owner()], [1, undefined]);
  await h.answer(asked.changeId, 'undo');
  assert.equal(lead.sent.length, 1);
  assert.match(lead.owner(), /^Agentrix: the owner changed this team's roles\..*developer = /);
  assert.equal(lead.owner(), undefined);
  // One the lead made and the owner took back before saying anything: the team is as the lead was told first, its own tool said otherwise.
  const made = await h.edit(create);
  await h.answer(made.changeId, 'undo');
  assert.match(lead.owner(), /^Agentrix: the owner changed this team's roles\./);
  assert.equal(lead.sent.length, 1);
});

test('a first role still brings the conductor its rules, and an undo before the pane is back is told once it is', async t => {
  const h = setup(t);
  h.save({});
  const lead = leadSession(h, 'thread'), asked = await h.edit({ ...create, access: 'all' });
  await h.answer(asked.changeId, 'allow');
  await h.waking;
  lead.take(lead.sent[0].clientMessageId);
  assert.match(lead.owner(), /this is your team as it stands now\..*toOwner: true/);
  const bound = h.session;
  h.sessions.delete('pane');
  await h.answer(asked.changeId, 'undo');
  h.sessions.set('pane', bound);
  h.edits.tell('pane');
  assert.match(lead.owner(), /none but you/);
  h.edits.tell('pane');
  assert.equal(lead.owner(), undefined);
});

test('a crash between the save and the record is settled from the settings: the line says it holds, and an undo works', async t => {
  const h = setup(t);
  for (const ask of [{ ...create, access: 'all' }, { action: 'change', role: 'developer', access: 'all' }]) {
    const { changeId, role } = await h.edit(ask);
    await h.crash(() => h.answer(changeId, 'allow'));
    assert.equal(h.lines.get(changeId).state, 'asking');
    await assert.rejects(h.answer(changeId, 'decline'), /已经处理过/);
    assert.deepEqual([h.lines.get(changeId).state, h.lines.get(changeId).undoable, h.role(role.seat).definition.access], ['done', true, 'all']);
    await h.answer(changeId, 'undo');
    assert.notEqual(h.role(role.seat)?.definition.access, 'all');
  }
  // A change without a question had no line yet: the next start shows it. An undo is settled the same way.
  let made;
  await h.crash(async () => { made = await h.edit({ action: 'enable', role: 'qa' }); });
  assert.equal(h.lines.has(made.changeId), false);
  h.edits.showQuestions();
  assert.deepEqual([h.lines.get(made.changeId).state, h.lines.get(made.changeId).undoable], ['done', true]);
  await h.crash(() => h.answer(made.changeId, 'undo'));
  h.edits.showQuestions();
  assert.deepEqual([h.lines.get(made.changeId).state, h.role('qa').enabled], ['undone', false]);
  assert.deepEqual(h.errors, []);
});

test('a crash before the save leaves the question open, and one the owner has edited since is never said to have failed', async t => {
  const h = setup(t), asked = await h.edit({ action: 'change', role: 'developer', access: 'all' }), { setRouting } = h.store;
  h.store.setRouting = function (...args) { if (args[4]?.check) return setRouting.apply(this, args); throw new Error('crash'); };
  await assert.rejects(h.answer(asked.changeId, 'allow'), /crash/);
  await assert.rejects(h.edit({ action: 'enable', role: 'qa' }), /crash/);
  h.store.setRouting = setRouting;
  h.restart();
  h.edits.showQuestions();
  assert.deepEqual([h.records().map(change => [change.id, change.state]), h.lines.get(asked.changeId).state], [[[asked.changeId, 'asking']], 'asking']);
  await h.crash(() => h.answer(asked.changeId, 'allow'));
  h.save({ ...h.roles(), developer: { ...h.roles().developer, model: 'opus' } });
  await h.answer(asked.changeId, 'allow');
  assert.deepEqual([h.lines.get(asked.changeId).state, h.role('developer').definition.access], ['done', 'all']);
  await assert.rejects(h.answer(asked.changeId, 'undo'), /后来又改过/);
});

test('a pane holds five open questions, and a finished change keeps its record while its line offers an undo', async t => {
  const h = setup(t), asked = [];
  for (let index = 0; index < 5; index++) asked.push(await h.edit({ ...create, name: `翻译${index}`, access: 'all' }));
  const { refused } = await h.edit({ action: 'change', role: 'developer', access: 'all' });
  for (const { role } of asked) assert.ok(refused.includes(`create ${role.seat} (${role.name})`), refused);
  await h.answer(asked[0].changeId, 'decline');
  h.wakes.pop().taken();
  assert.equal((await h.edit({ action: 'change', role: 'developer', access: 'all' })).state, 'asking');
  for (let index = 0; index < 103; index++) assert.equal((await h.edit({ action: index % 2 ? 'disable' : 'enable', role: 'qa' })).state, 'done');
  const kept = new Set(h.records().map(change => change.id)), offered = [...h.lines.values()].filter(line => line.undoable).map(line => line.changeId);
  assert.deepEqual([kept.size, offered.length, offered.filter(id => !kept.has(id))], [105, 100, []]);
});

test('an allow that died before its save leaves the question open, whatever the owner set since', async t => {
  for (const [set, access] of [[{ model: 'opus' }, 'scoped'], [{ definition: { description: 'Build.', access: 'read' } }, 'read']]) {
    const h = setup(t), { changeId } = await h.edit({ action: 'change', role: 'developer', access: 'all', model: 'opus' });
    await h.dies(() => h.answer(changeId, 'allow'));
    h.save({ developer: { ...developer, ...set } });
    h.edits.showQuestions();
    h.edits.tell('pane');
    assert.deepEqual([h.lines.get(changeId).state, h.records()[0].state, h.records()[0].saving, h.wakes.length], ['asking', 'asking', undefined, 0]);
    await h.answer(changeId, 'allow');
    assert.deepEqual([h.lines.get(changeId).state, h.access('developer')], ['failed', access]);
  }
});

test('a change of the lead that died before its save is no change, though the owner made the same one or a role with its id', async t => {
  const same = { ...developer, model: 'opus' }, check = { name: '校对', definition: { description: 'Check.', access: 'read' }, enabled: true };
  for (const [payload, roles] of [[{ action: 'change', role: 'developer', model: 'opus' }, { developer: same }],
    [{ action: 'enable', role: 'qa' }, { developer, qa: { enabled: true } }], [create, { developer, 'x-role-1': check }]]) {
    const h = setup(t);
    await h.dies(() => h.edit(payload));
    const [{ id }] = h.records();
    h.save(roles);
    const own = h.roles();
    h.edits.showQuestions();
    assert.deepEqual([h.lines.size, h.records()], [0, []]);
    await assert.rejects(h.answer(id, 'undo'), /找不到/);
    assert.deepEqual(h.roles(), own);
  }
});

test('an undo that died before its save is not made, and never reverts what the owner set since', async t => {
  const h = setup(t), { changeId } = await h.edit({ action: 'change', role: 'developer', access: 'all', model: 'opus' });
  await h.answer(changeId, 'allow');
  await h.dies(() => h.answer(changeId, 'undo'));
  h.save({ developer: { ...h.roles().developer, model: 'sonnet' } });
  h.edits.showQuestions();
  assert.deepEqual([h.lines.get(changeId).state, h.records()[0].state], ['done', 'done']);
  await assert.rejects(h.answer(changeId, 'undo'), /后来又改过/);
  assert.deepEqual([h.access('developer'), h.roles().developer.model], ['all', 'sonnet']);
  // The same in a project that had no settings of its own: a second click then does it.
  const fresh = setup(t, null);
  fresh.template({ 'x-role-1': { name: '校对', definition: { description: 'Check.', access: 'read' }, enabled: true } });
  const gone = await fresh.edit({ action: 'remove', role: 'x-role-1' });
  await fresh.dies(() => fresh.answer(gone.changeId, 'undo'));
  fresh.edits.showQuestions();
  assert.deepEqual([fresh.lines.get(gone.changeId).state, fresh.role('x-role-1')], ['done', undefined]);
  await fresh.answer(gone.changeId, 'undo');
  assert.deepEqual([fresh.lines.get(gone.changeId).state, fresh.role('x-role-1').name], ['undone', '校对']);
});

test('a change that died after its save is made, and is the owner’s once they edited the role, even back to the same', async t => {
  const h = setup(t);
  await h.dies(() => h.edit({ action: 'change', role: 'developer', model: 'opus' }), true);
  await h.dies(() => h.edit({ action: 'enable', role: 'qa' }), true);
  const [change, on] = h.records().map(item => item.id), made = h.roles();
  h.save({ ...made, developer: { ...made.developer, effort: 'low' }, architect: { enabled: true } });
  h.save({ ...h.roles(), developer: made.developer });
  h.edits.showQuestions();
  assert.deepEqual([change, on].map(id => [h.lines.get(id).state, h.lines.get(id).undoable]), [['done', true], ['done', true]]);
  await assert.rejects(h.answer(change, 'undo'), /后来又改过/);
  assert.equal(h.roles().developer.model, 'opus');
  await h.answer(on, 'undo');
  assert.equal(h.role('qa').enabled, false, 'the owner edited other roles only');
});

test('a save that died between the trust and the project’s file is made where the trust alone holds it, and not where no file came to be', async t => {
  const h = setup(t), wide = await h.edit({ action: 'change', role: 'developer', access: 'all' });
  await h.torn(() => h.answer(wide.changeId, 'allow'));
  assert.deepEqual([h.access('developer'), h.store.seatsInfo('p').routing.state, h.lines.get(wide.changeId).state], ['all', 'pending', 'done']);
  // The owner takes the file as it was: their edit, so there is nothing left to undo.
  assert.equal(h.store.resolveRouting('p', 'apply', h.store.seatsInfo('p').routing.digest).ok, true);
  await assert.rejects(h.answer(wide.changeId, 'undo'), /后来又改过/);
  assert.equal(h.access('developer'), 'scoped');

  const fresh = setup(t, null);
  fresh.template();
  const asked = await fresh.edit({ action: 'change', role: 'developer', access: 'all' });
  await fresh.torn(() => fresh.answer(asked.changeId, 'allow'));
  assert.deepEqual([fresh.access('developer'), fs.existsSync(fresh.file), fresh.records()[0].state, shownKey(fresh)], ['scoped', false, 'asking', keyOf(asked)]);
  // Dead again before a second save, with settings of the owner in between: the first try proves nothing.
  await fresh.dies(() => fresh.answer(asked.changeId, 'allow'));
  fresh.save({ developer, qa: { enabled: true } });
  fresh.edits.showQuestions();
  assert.deepEqual([fresh.records()[0].state, fresh.lines.get(asked.changeId).state], ['asking', 'asking']);
  await fresh.answer(asked.changeId, 'allow');
  assert.deepEqual([fresh.access('developer'), fresh.role('qa').enabled, fresh.lines.get(asked.changeId).state], ['all', true, 'done']);
});

// A project without a team file, whose lead asked for full access of the developer. put: a team file comes from elsewhere.
async function askedFresh(t) {
  const h = setup(t, null);
  h.template();
  const { changeId } = await h.edit({ action: 'change', role: 'developer', access: 'all' });
  h.put = text => { fs.mkdirSync(path.dirname(h.file), { recursive: true }); fs.writeFileSync(h.file, text); };
  h.stored = () => JSON.parse(fs.readFileSync(h.store.optionsFile, 'utf8')).routing;
  h.source = () => { const { layer, state, notice } = h.store.seatsInfo('p').routing; return [layer, state, notice]; };
  return Object.assign(h, { changeId, allow: () => h.answer(changeId, 'allow') });
}

test('a first save that never wrote its file leaves no trust: a team file that comes later waits for the owner without the access', async t => {
  const whole = await askedFresh(t);
  await whole.allow();
  const same = fs.readFileSync(whole.file, 'utf8'), other = JSON.parse(same);
  delete other.roles.developer.definition;
  for (const later of [same, JSON.stringify(other)]) for (const answer of ['decline', null]) {
    const h = await askedFresh(t);
    await h.torn(h.allow);
    assert.deepEqual([h.stored().trust, h.stored().trustByPath, h.stored().v2.trust, h.source()], [{}, {}, undefined, ['template', 'absent', undefined]]);
    if (answer) await h.answer(h.changeId, answer);
    h.put(later);
    assert.deepEqual([h.lines.get(h.changeId).state, h.access('developer'), h.store.dispatchSeats('p').developer.access, h.source()],
      [answer ? 'declined' : 'asking', 'scoped', 'scoped', ['template', 'pending', undefined]]);
  }
  const again = await askedFresh(t);
  await again.torn(again.allow);
  await again.allow();
  assert.deepEqual([again.lines.get(again.changeId).state, again.access('developer'), again.source()], ['done', 'all', ['file', 'trusted', undefined]]);
  again.put(JSON.stringify(other));
  assert.deepEqual([again.access('developer'), again.source()], ['all', ['accepted', 'pending', undefined]], 'what the owner allowed holds until they reviewed the file');
});

test('a trust that cannot be taken back keeps its change unsettled, and the next answer settles it', async t => {
  const h = await askedFresh(t);
  await h.torn(h.allow, () => { h.store.persistOptions = () => false; });
  await assert.rejects(h.answer(h.changeId, 'decline'), /暂时保存不了/);
  assert.deepEqual([h.records()[0].saving.id, h.stored().trust.p.changes[0].id, h.lines.get(h.changeId).state], [h.changeId, h.changeId, 'asking']);
  delete h.store.persistOptions;
  await h.answer(h.changeId, 'decline');
  assert.deepEqual([h.records()[0].saving, h.stored().trust, h.lines.get(h.changeId).state], [undefined, {}, 'declined']);
});

test('an undo restores that role in the project’s own team and never follows an edited template', async t => {
  const h = setup(t, null);
  h.template();
  const { changeId } = await h.edit({ action: 'change', role: 'developer', model: 'opus' });
  h.template({ developer: { ...developer, effort: 'low' }, qa: { enabled: true, definition: { description: 'Check.', access: 'all' } } });
  await h.answer(changeId, 'undo');
  assert.deepEqual([h.lines.get(changeId).state, h.roles().developer, h.role('qa').enabled, h.access('qa')], ['undone', developer, false, 'read']);
  assert.equal(h.store.seatsInfo('p').routing.state, 'trusted');
});

test('an undo keeps a team file that another program wrote or the owner edited; key order and spacing are no edit', async t => {
  const start = async () => { const h = setup(t, null); h.template(); return { h, ...await h.edit({ action: 'change', role: 'developer', model: 'opus' }) }; };
  for (const text of ['{ "written": "by another program" }', JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, note: 'mine', roles: { developer } })]) {
    const early = await start(), late = await start(), { setRouting } = late.h.store;
    fs.writeFileSync(early.h.file, text);
    await assert.rejects(early.h.answer(early.changeId, 'undo'), /团队设置文件/);
    late.h.store.setRouting = function (...args) { fs.writeFileSync(late.h.file, text); return setRouting.apply(this, args); };
    await assert.rejects(late.h.answer(late.changeId, 'undo'), /请重试/);
    for (const { h, changeId } of [early, late]) assert.deepEqual([fs.readFileSync(h.file, 'utf8'), h.lines.get(changeId).state], [text, 'done']);
  }
  const { h, changeId } = await start(), { roles, ...rest } = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  fs.writeFileSync(h.file, JSON.stringify({ roles, ...rest }));
  await h.answer(changeId, 'undo');
  assert.deepEqual([h.roles().developer, fs.existsSync(h.file)], [developer, true]);
});

test('after the owner kept their settings over an edited file, the refusal says so and what they can do', async t => {
  const h = setup(t), { changeId } = await h.edit({ ...create, access: 'all' });
  fs.writeFileSync(h.file, fs.readFileSync(h.file, 'utf8').replace('sonnet', 'opus'));
  h.store.resolveRouting('p', 'keep', h.store.seatsInfo('p').routing.digest);
  const { refused } = await h.edit({ action: 'enable', role: 'qa' });
  assert.match(refused, /kept their settings.*team settings.*overwrite the file/);
  assert.doesNotMatch(refused, /not reviewed/);
  await assert.rejects(h.answer(changeId, 'allow'), /你保留了自己的设置.*用当前设置覆盖文件/);
  h.store.resolveRouting('p', 'overwrite', h.store.seatsInfo('p').routing.digest);
  await h.answer(changeId, 'allow');
  assert.equal(h.lines.get(changeId).state, 'done');
});

test('a question about the team stays until it is answered, and a question answered before never comes back with it', async t => {
  const h = setup(t), said = { key: 'role:handback:1', at: 1, text: '@主人 选哪个？', speaker: { role: 'role' } };
  assert.equal(h.decisions.observe(h.project, 'pane', said), true);
  h.decisions.clear('pane');
  const asked = await h.edit({ ...create, access: 'all' });
  h.decisions.clear('pane');
  assert.equal(shownKey(h), keyOf(asked), 'nothing but its answer takes it away');
  h.edits.showQuestions('pane');
  assert.equal(h.decisions.observe(h.project, 'pane', said), false);
  await h.answer(asked.changeId, 'decline');
  h.edits.showQuestions('pane');
  assert.equal(shownKey(h), null);
});
