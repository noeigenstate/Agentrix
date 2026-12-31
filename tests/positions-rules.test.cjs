require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { createTeamEdits } = require('../electron/features/routing/team-edit.cjs');
const { launchNote, modeNote, routingChangeNote } = require('../electron/features/routing/mode-notes.cjs');
const { OWNER_CHAT_RULE } = require('../electron/features/agents/role-definition.cjs');
const { READING_NOTE } = require('../electron/features/agents/reading-note.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');
const { editTeamTool } = require('../electron/features/team/edit-team.cjs');
const { positionOf } = require('../electron/shared/positions.mjs');

const LEAD = 'research-lead', custom = (name, access) => ({ enabled: true, name, definition: { description: 'Do it.', access } });
const team = { developer: { enabled: true }, reviewer: { enabled: true }, 'x-role-1': custom('研究员', 'read'), 'x-role-2': custom('工程经理', 'scoped') };
const chosen = { enabled: true, model: 'gpt-6.1-sol', effort: 'medium', fast: false };

// A real settings store. Main's part (the panes of the positions) is a field of the project here.
function setup(t, roles = { ...team, [LEAD]: chosen }, agents = { claude: { installed: true }, codex: { installed: true } }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-positions-rules-'))), dataDir = path.join(root, 'profile');
  const project = { id: 'p', name: 'Local', path: path.join(root, 'project'), terminals: [{ id: 'r' }] }, ssh = { id: 's', kind: 'ssh', name: 'Remote', path: '/srv/app' };
  fs.mkdirSync(project.path);
  const f = { root, dataDir, project, ssh, file: path.join(project.path, '.agentrix/routing.json'), sessions: new Map(), moved: [] };
  f.store = new RoutingStore({ dataDir, guideFile: path.join(__dirname, '../resources/routing/model-routing.md'), getProjects: () => [project, ssh],
    getAgents: () => agents, report: assert.fail, positionOf: (id, terminal) => id === 'p' ? positionOf(project, terminal) : null, changed: moves => { f.moved.push([...moves]); } });
  t.after(() => { f.store.close(); return fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  f.save = (next, more) => f.store.setRouting('project', 'p', { conductor: true, roles: next, ...more }, f.store.seatsInfo('p').routing.digest);
  f.split = () => { project.positions = { researcher: 'r', manager: 'p' }; };
  f.choice = () => f.store.seatsInfo('p').config.roles[LEAD];
  if (roles) assert.equal(f.save(roles).ok, true);
  return f;
}

test('the Researcher hands over at once without planning; the manager keeps the lead’s rules, reports by letter and gets no reply rules', () => {
  const note = (position, roles) => launchNote({ conductor: true, position, roles }), chat = OWNER_CHAT_RULE.replaceAll('\n', ' ');
  const researcher = note('researcher'), manager = note('manager');
  for (const text of [researcher, manager, note('researcher', []), note('manager', []), modeNote(true, null, false, true, [], true, 'manager')]) {
    assert.ok(text.length <= 4500, `${text.length} characters`);
    assert.doesNotMatch(text, /["\\\n\r]/);
    assert.match(text, /Agentrix runs this session in conductor mode: you are the /);
  }
  assert.match(researcher, /call hand_over in that same turn and plan nothing first: do not read the project, start members or ask back, and name no parts, files or order of work\./);
  assert.match(researcher, /in one sentence what was handed over; without that sentence nothing changed/);
  for (const tool of ['tell_manager', 'stop_manager', 'manager_status']) assert.ok(researcher.includes(tool), tool);
  assert.match(researcher, /it and every member it started stop at once, yours go on/);
  assert.ok(researcher.endsWith(chat));
  assert.doesNotMatch(researcher, /allowed files|one role per module|waive_check|watch_ci/);
  assert.match(manager, /Do a task yourself if \(1\).*Start 2\+ parts with one start_roles.*then call report\./);
  assert.match(manager, /findings against the letter and return any mismatch/);
  // A measured task went back for one check of the owner's that was missing, and took four minutes more for the reviews asked for beside it.
  assert.match(researcher, /back only for something the owner's words ask for that the report shows missing, and ask for nothing beyond it, no further reviews\./);
  for (const text of [manager, note('manager', [])]) assert.match(text, /Before you report done, every check the owner's words name must have been made just as they say/);
  assert.doesNotMatch(manager, /toOwner|[Aa]sk the owner|the owner's (message|spec)|hand_over/);
  assert.ok(!manager.includes(chat) && !note('manager', []).includes(chat));
  assert.doesNotMatch(manager + note('manager', []), /@Owner/, 'the manager never asks the owner');
  assert.match(note('researcher', []), /No read-only role is on this team/);
  assert.match(note('manager', []), /complete tasks directly yourself and do not call start_role/);
  assert.match(routingChangeNote([], { position: 'researcher' }), /none but you\. .*you are the Researcher/);
  assert.equal(launchNote({ conductor: false, position: 'manager' }), launchNote({ conductor: false }));
  const start = position => startupNote(READING_NOTE, '/h.md', null, { note: note(position), position });
  assert.ok(start('researcher').startsWith(READING_NOTE) && start('researcher').includes('【交付】'));
  assert.ok(!start('manager').includes(READING_NOTE) && !start('manager').includes('【交付】') && start('manager').includes(' Before your first reply'));
  assert.equal(startupNote('R.', null, null, null, null, null, 'manager').includes('【交付】'), false);
});

test('the Researcher’s seat is in no list of the team, and its pane sees it as the lead beside read-only workers', t => {
  const f = setup(t), base = f.store.seatsInfo('p');
  const { positions, config, ...rest } = base;
  assert.deepEqual([positions, config.roles[LEAD]], [{ researcher: LEAD, manager: 'orchestrator' }, chosen]);
  assert.doesNotMatch(JSON.stringify(rest), /research-lead/, 'roles, seats, shipped order, defaults, template, effective and issues');
  assert.equal(LEAD in f.store.dispatchSeats('p'), false);
  assert.doesNotMatch(f.store.seatTable('p') + f.store.noticeState('p', {}).team, /research-lead/);
  f.split();
  const info = f.store.seatsInfo('p', 'r'), manager = f.store.seatsInfo('p', 'p');
  assert.deepEqual([info.lead, info.leadAgent, info.effective[LEAD], info.positions], [LEAD, 'codex', { model: 'gpt-6.1-sol', effort: 'medium', fast: false }, positions]);
  assert.deepEqual(info.roles.filter(role => role.enabled).map(role => role.id).sort(), ['reviewer', 'x-role-1']);
  assert.ok(info.roles.every(role => role.kind !== 'lead' && role.definition.access === 'read'));
  assert.deepEqual([info.authors, info.seats.includes(LEAD), 'orchestrator' in info.effective], [[], false, false]);
  assert.deepEqual([manager.lead, manager.leadAgent, manager.roles, manager.effective], ['orchestrator', 'claude', base.roles, base.effective]);
});

test('each position starts on its own model with its own team, note and seat file; without a model the Researcher has the lead’s', t => {
  const f = setup(t);
  f.split();
  assert.equal(f.store.leadOptions('p', 'codex', { position: 'researcher' }).model, 'gpt-6.1-sol');
  assert.equal(f.store.leadOptions('p', 'claude', { position: 'manager' }).model, f.store.leadOptions('p', 'claude').model);
  const start = (position, agent) => f.store.launch(f.project, false, 'session-' + position, { agent, started: true, position });
  const researcher = start('researcher', 'codex'), manager = start('manager', 'claude');
  assert.match(researcher.note, /you are the Researcher.*reviewer = .*x-role-1 = /);
  assert.doesNotMatch(researcher.note, /developer = |x-role-2 = |Do not read a guide/);
  assert.match(manager.note, /you are the Engineering Manager.*developer = .*x-role-2 = /);
  assert.deepEqual([researcher.position, researcher.guide, researcher.seatsMap[LEAD].model], ['researcher', null, 'gpt-6.1-sol']);
  // A start finds the card folder under the lead's own key, and a writer can be started read-only with its card.
  assert.deepEqual([researcher.agentSeats.orchestrator.model, !!researcher.agentSeats.orchestrator.roleDir, !!researcher.agentSeats.developer.card, LEAD in researcher.agentSeats],
    ['gpt-6.1-sol', true, true, false]);
  const spec = { agent: 'codex', terminalId: 'r' }, state = f.store.noticeState('p', spec);
  assert.doesNotMatch(state.team, /developer|research-lead/);
  assert.match(f.store.modeNote(f.project, 'k', 'codex', false, { ...spec, position: 'researcher' }), /mode you were told before\. Agentrix runs this session in conductor mode: you are the Researcher/);
  assert.match(f.store.teamChange(f.project, 'k', '', spec).note, /as it stands now.*you are the Researcher/);
  assert.equal(f.save({ ...team, [LEAD]: { enabled: true } }).ok, true);
  assert.equal(f.store.seatsInfo('p', 'r').effective[LEAD].model, f.store.seatsInfo('p').effective.orchestrator.model);
  assert.deepEqual(f.moved.at(-1), ['p'], 'the Researcher moves to another CLI');
});

test('the choice is saved, kept while off, only for a local project in conductor mode, and an edited file shows it in its review', t => {
  const f = setup(t), written = () => JSON.parse(fs.readFileSync(f.file, 'utf8')).roles[LEAD];
  assert.deepEqual(written(), chosen);
  assert.equal(f.save({ ...team, [LEAD]: { ...chosen, enabled: false } }).ok, true);
  assert.deepEqual([written().model, f.store.seatsInfo('p').positions], [chosen.model, null]);
  assert.equal(f.save({ ...team, [LEAD]: chosen }, { conductor: false }).ok, true);
  assert.equal(f.store.seatsInfo('p').positions, null, 'conductor mode is off');
  assert.equal(f.save({ ...team, [LEAD]: { enabled: true, name: 'X' } }).code, 'invalid-role');
  assert.equal(f.store.setRouting('template', null, { conductor: true, roles: { [LEAD]: chosen } }, null).ok, true);
  assert.equal(f.store.setRouting('project', 's', { conductor: true, roles: { [LEAD]: chosen } }, null).ok, true);
  assert.deepEqual([null, 's'].map(id => { const { template, config, positions } = f.store.seatsInfo(id); return [template.roles, config?.roles[LEAD], positions]; }), [[{}, undefined, null], [{}, undefined, null]]);
  fs.writeFileSync(f.file, JSON.stringify({ format: 'agentrix-routing', version: 2, conductor: true, roles: { ...team, [LEAD]: chosen } }));
  assert.equal(f.save({ ...team, [LEAD]: { ...chosen, enabled: false } }).ok, true);
  const text = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  text.roles[LEAD].enabled = true;
  fs.writeFileSync(f.file, JSON.stringify(text));
  const { state, error, review, digest } = f.store.seatsInfo('p', null, true).routing;
  assert.deepEqual([state, error, review.ignored, review.roleChanges.map(change => [change.role, change.status])], ['pending', undefined, [], [[LEAD, 'added']]]);
  assert.equal(f.store.resolveRouting('p', 'apply', digest).ok, true);
  assert.ok(f.store.seatsInfo('p').positions);
});

// The conversation's side of a change: its lines by change, and panes that can be closed.
function edits(f) {
  const lines = new Map(), closed = new Set();
  const made = createTeamEdits({ dataDir: f.dataDir, routing: () => f.store, calls: () => [], pendingChecks: () => [], decisions: { stand() {}, clear() {} },
    sessionOf: id => f.sessions.get(id), wakeLead: () => assert.fail('no wake'), report: assert.fail, rooms: { teamHolds: () => true,
      teamOrigin(_project, terminal) { if (closed.has(terminal)) throw new Error('closed'); return { segmentId: 's', speaker: { kind: 'agent', role: 'lead' } }; },
      async teamChange(_project, terminalId, { block }) { lines.set(block.changeId, { terminalId, ...block }); return !closed.has(terminalId); } } });
  const edit = (action, terminalId = 'p', more) => made.edit({ terminalId }, f.project, { action, ...more });
  return { lines, closed, edit, undo: id => made.answer('p', 'p', id, 'undo') };
}

test('split_lead and join_leads save the choice at once, are told where the manager goes on, and each can be undone', async t => {
  const f = setup(t, team), h = edits(f);
  const split = await h.edit('split_lead');
  assert.deepEqual([split.state, split.role.seat, f.choice(), h.lines.get(split.changeId).undoable], ['done', LEAD, { enabled: true }, true]);
  await h.undo(split.changeId);
  assert.deepEqual([f.store.seatsInfo('p').positions, h.lines.get(split.changeId).state], [null, 'undone']);
  assert.equal(f.save({ ...team, [LEAD]: chosen }).ok, true);
  f.split();
  const join = await h.edit('join_leads', 'r');
  assert.deepEqual([join.state, f.choice(), h.lines.get(join.changeId).terminalId], ['done', { ...chosen, enabled: false }, 'p']);
  delete f.project.positions;
  await h.undo(join.changeId);
  assert.deepEqual(f.choice(), chosen);
  const { tool } = editTeamTool((name, description, properties) => ({ name, description, inputSchema: { properties } }), () => true);
  assert.match(tool.description, /only when the owner asked for it/);
  assert.ok(['split_lead', 'join_leads'].every(action => tool.inputSchema.properties.action.enum.includes(action)));
});

test('a split or a join that cannot be is refused in words and changes nothing', async t => {
  const f = setup(t, team), h = edits(f), refused = async (...args) => (await h.edit(...args)).refused, live = { nativeStructured: true, status: 'running' };
  const before = fs.readFileSync(f.file, 'utf8');
  assert.match(await refused('join_leads'), /one lead already/);
  assert.match(await refused('split_lead', 'p', { role: 'qa' }), /takes no role\. It takes: nothing else/);
  assert.match(await refused('change', 'p', { role: LEAD, effort: 'low' }), /lead's own seat/);
  for (const id of ['p', 'r']) f.sessions.set(id, live);
  assert.match(await refused('split_lead'), /Another conversation of this project is open/);
  f.sessions.clear();
  h.closed.add('p');
  assert.match(await refused('split_lead'), /closed or has not started/);
  h.closed.clear();
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  const join = await (async () => { await h.edit('split_lead'); return h.edit('join_leads'); })();
  for (const id of ['p', 'r']) f.sessions.set(id, live);
  await assert.rejects(h.undo(join.changeId), /先关掉它/);
  assert.equal(f.store.seatsInfo('p').positions, null);
  f.sessions.clear();
  assert.equal(f.save(team, { conductor: false }).ok, true);
  assert.match(await refused('split_lead'), /Two leads need conductor mode/);
  assert.equal(f.save({ ...team, [LEAD]: chosen }).ok, true);
  assert.match(await refused('split_lead'), /two leads already/);
  const alone = setup(t, { ...team, [LEAD]: { ...chosen, enabled: false } }, { claude: { installed: true }, codex: { installed: false } });
  assert.match((await edits(alone).edit('split_lead')).refused, /CLI of the Researcher's model cannot run here/);
});
