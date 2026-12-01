const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { modeNote, launchNote } = require('../electron/features/routing/mode-notes.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');

test('writing a session mode reports a switch only when it replaces the other mode', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-mode-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'session.json'), mode = () => fs.readFileSync(file + '.mode', 'utf8');
  assert.equal(updateBootstrapMode(file, false), false, 'the first write is the launch, not a switch');
  assert.equal(mode(), 'native\n');
  assert.equal(updateBootstrapMode(file, false), false);
  assert.equal(updateBootstrapMode(file, true), true);
  assert.equal(mode(), 'conductor\n');
  assert.equal(updateBootstrapMode(file, true), false);
  assert.equal(updateBootstrapMode(file, undefined), true, 'a project without the flag is native');
  assert.equal(mode(), 'native\n');
});

test('the mode note names the new mode, and a conductor is sent to its instructions and tools', () => {
  const conductor = modeNote(true, 'C:\\routing\\model-routing.md'), native = modeNote(false, 'C:/routing/model-routing.md');
  assert.match(conductor, /owner has just switched this conversation's mode/);
  assert.match(conductor, /in conductor mode/);
  assert.match(conductor, /read and follow C:\/routing\/model-routing\.md; start roles with the start_role tool\./);
  assert.match(conductor, /Everyone is in the same project group chat\. After your start_role calls, address each assigned role directly with @role/);
  assert.match(conductor, /@前端, @后端, or @Frontend.*in one or two sentences to state the task and end the turn immediately\./);
  assert.match(conductor, /Do not report to the owner in the third person that you launched a role, and do not repeat model names, effort, or fast settings\./);
  assert.doesNotMatch(conductor, /tell the owner what you launched/);
  assert.match(conductor, /Agentrix notifies you when a role finishes or waits for input\./);
  assert.doesNotMatch(modeNote(true, '/remote/guide.md', true), /local Claude Code terminal/);
  assert.match(native, /in native mode/);
  assert.doesNotMatch(native, /model-routing|start_role/);
  assert.doesNotMatch(modeNote(true, undefined), /read and follow/);
});

test('conductor startup and mode switching both give the lead the role escalation rules', () => {
  const startup = conductor => launchNote({ conductor });
  for (const text of [startup(true), modeNote(true)]) {
    assert.match(text, /Read needsDecision from role_result\. Decide each listed question and continue or restart the role with your decision/);
    assert.match(text, /Ask the owner only about irreversible or outward-facing actions.+or product decisions they have not delegated/);
    assert.match(text, /Ask once with options and a recommendation/);
    assert.match(text, /Claude roles can run commands and tests.*never commit, push, or run git reset --hard.*Read-only roles must leave project files untouched/);
    assert.match(text, /Ask implementation roles for simple functional checks only\. Assign comprehensive testing separately to a testing role/);
    assert.match(text, /For each needsApproval entry in role_result, do the refused action yourself if allowed, or ask the owner once and restart the role with a wider allowance if approved/);
  }
  for (const text of [startup(false), modeNote(false)]) assert.doesNotMatch(text, /needsDecision|needsApproval/);
});

test('SSH conductor notes describe the tool connection and the lack of interactive role menus', () => {
  const context = launchNote({ conductor: true, remote: true, guidePath: '{AGENTRIX_ROUTING}' });
  assert.match(context, /SSH roles have no interactive menu for answer_role/);
  const change = modeNote(true, null, true);
  assert.match(change, /reopen it to connect the role tools/);
  assert.doesNotMatch(change, /read and follow/);
  assert.doesNotMatch(modeNote(false, null, true), /reopen/);
});

test('an automatic terminal role notice leaves the mode note for the next owner prompt', () => {
  const session = { modeNote: 'Conductor mode is on.', roleNoticeHookUntil: Date.now() + 30000 };
  const host = createNativeHost({ sessions: new Map([['pane', session]]) });
  assert.equal(host.takeModeNote('pane'), null);
  session.roleNoticeHookUntil = 0;
  assert.equal(host.takeModeNote('pane'), 'Conductor mode is on.');
  assert.equal(host.takeModeNote('pane'), null);
});

test('a running conductor is told a changed seat table once; native mode and an unchanged table tell nothing', t => {
  const { RoutingStore } = require('../electron/features/routing/store.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-routing-change-'));
  const project = { id: 'p', name: 'Isolated', path: path.join(root, 'project') }; fs.mkdirSync(project.path);
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }) });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.routingChange('p', 'session', undefined), null, 'native mode tells no seats');
  const orchestrator = { model: 'claude-fable-5-2', effort: 'medium' };
  const save = orchestrator => store.setRouting('project', 'p', { roles: { orchestrator }, conductor: true }, store.seatsInfo('p').routing.digest);
  assert.deepEqual(save(orchestrator), { ok: true });
  const first = store.routingChange('p', 'session', undefined);
  assert.match(first.note, /^Agentrix: the owner changed model routing\. .*\(orchestrator\): claude-fable-5-2 · medium/);
  assert.match(first.note, /Agentrix will try to switch this session to the orchestrator seat\. Check the CLI for the active model, effort, and fast mode\.$/);
  assert.equal(store.routingChange('p', 'session', first.table), null, 'an unchanged table is not told again');
  assert.deepEqual(save({ ...orchestrator, effort: 'high' }), { ok: true });
  assert.match(store.routingChange('p', 'session', first.table).note, /\(orchestrator\): claude-fable-5-2 · high/);
});
