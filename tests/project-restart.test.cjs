const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');

const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-project-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(root, 'workspace.json'));
  const [one, other] = ['one', 'other'].map(name => { fs.mkdirSync(path.join(root, name)); return store.add(path.join(root, name)).project; });
  const native = store.addTerminal(one.id), agy = store.addTerminal(one.id), unstarted = store.addTerminal(one.id);
  const claudeId = '11111111-1111-4111-8111-111111111111', agyId = '22222222-2222-4222-8222-222222222222';
  const sessions = new Map([
    [one.id, { status: 'shell' }],
    [native, { status: 'codex', nativeStructured: true, nativeMode: 'claude-sdk', agent: 'claude', claudeSessionId: claudeId }],
    [agy, { status: 'codex', nativeStructured: true, nativeMode: 'agy-acp', agent: 'agy', reportedThreadId: agyId }],
    [other.id, { status: 'shell' }],
  ]);
  // The conversations the router saved for them, as their restore records hold them.
  store.setRestore(native, { agent: 'claude', threadId: claudeId }); store.setRestore(agy, { agent: 'agy', threadId: agyId });
  const restorePlans = new Map([[one.id, {}], [other.id, {}]]);
  const events = [], dialogs = [];
  let response = 1;
  const handlers = new Map();
  const nativeSessions = {
    // A conversation answers while its stand-in session says so.
    snapshot: id => ({ state: sessions.get(id)?.answering ? 'running' : 'idle' }),
    async forget(id) { events.push(['forget', id]); },
    async start(id, options) { events.push(['native-start', id, options.agent, options.resume, options.launch?.providerSessionId ?? null]); },
  };
  const findProject = id => store.findTerminal(id).project;
  const dialog = { showMessageBox: async (_window, options) => { dialogs.push(options); return { response }; } };
  registerAppTerminal({
    store, registerTerminalIpc, sessions, restorePlans, nativeSessions, startupErrors: new Map(),
    findProject, broadcast() {}, t: translate, window: null, AgentCalls: { forTerminal: () => null }, dialog,
    confirmTerminalClose: createCloseGuards({ dialog, getWindow: () => null, sessions, findProject, t: translate }).confirmTerminalClose,
    disposeTerminal: (id, options) => { sessions.delete(id); events.push(['dispose', id, options]); },
    startTerminal: id => events.push(['start', id]),
  }, { handle: (name, handler) => handlers.set(name, handler), listen() {} });
  return {
    store, one, other, native, agy, unstarted, claudeId, agyId, sessions, restorePlans, events, dialogs,
    restart: id => handlers.get('terminal:restartProject')(id),
    answer: value => { response = value; },
  };
}

test('重启当前项目 restarts every running pane of the project including Antigravity, and no other project', async t => {
  const { one, other, native, agy, unstarted, claudeId, agyId, restorePlans, events, dialogs, restart } = fixture(t);
  assert.equal(await restart(agy), true, 'any pane of the project names it, including Antigravity');
  assert.ok(events.some(([kind, id]) => kind === 'start' && id === one.id), 'plain shell pane restarts as a terminal');
  assert.ok(events.some(([kind, id, agent, resume, conv]) => kind === 'native-start' && id === native && agent === 'claude' && resume === true && conv === claudeId));
  assert.ok(events.some(([kind, id, agent, resume, conv]) => kind === 'native-start' && id === agy && agent === 'agy' && resume === true && conv === agyId));
  assert.ok(!events.some(([, id]) => [other.id, unstarted].includes(id)), 'the other project and a pane never started are left alone');
  assert.deepEqual([restorePlans.has(one.id), restorePlans.has(other.id)], [false, true]);
  assert.deepEqual(dialogs, [], 'with no role at work nothing is asked');
});

test('with roles at work across panes including Antigravity the owner confirms once, told how many; cancelling restarts nothing', async t => {
  const { one, native, agy, sessions, events, dialogs, restart, answer } = fixture(t);
  sessions.get(native).calls = { openDispatch: () => ({ count: 2 }) };
  sessions.get(agy).calls = { openDispatch: () => ({ count: 1 }) };
  sessions.get(one.id).calls = { openDispatch: () => ({ count: 1 }) };
  answer(0);
  assert.equal(await restart(one.id), false);
  assert.deepEqual(events, [], 'a cancelled restart changes nothing');
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].detail, /4 个角色正在运行，重启会打断它们/);
  assert.equal(dialogs[0].buttons[dialogs[0].cancelId], '取消');
  answer(1);
  assert.equal(await restart(one.id), true);
  assert.ok(events.some(([kind, id]) => kind === 'start' && id === one.id));
  assert.ok(events.some(([kind, id]) => kind === 'native-start' && id === native));
  assert.ok(events.some(([kind, id]) => kind === 'native-start' && id === agy));
});

test('重新连接 SSH asks what one pane’s restart asks while a conversation is answering; cancelling reconnects nothing, and a quiet project is not asked', async t => {
  const { store, sessions, events, dialogs, restart, answer } = fixture(t);
  const remote = store.addSSH({ host: 'fixture', path: '/srv/fixture' }).project;
  const view = { status: 'codex', nativeStructured: true, cliActive: true, nativeMode: 'codex-app-server', agent: 'codex', projectId: remote.id };
  sessions.set(remote.id, view);
  assert.equal(await restart(remote.id), true);
  assert.deepEqual([dialogs, events.some(([kind, id]) => kind === 'dispose' && id === remote.id)], [[], true], 'an idle conversation is reconnected without a question');
  events.length = 0; sessions.set(remote.id, view); view.answering = true; answer(0);
  assert.equal(await restart(remote.id), false);
  assert.deepEqual(events, [], 'a cancelled reconnect changes nothing');
  assert.deepEqual([dialogs.length, dialogs[0].title, dialogs[0].message, dialogs[0].buttons], [1, '重启项目', `重启“${remote.name}”的 1 个终端？`, ['取消', '确认重启']]);
  answer(1);
  assert.equal(await restart(remote.id), true);
  assert.ok(events.some(([kind, id]) => kind === 'dispose' && id === remote.id));
});
