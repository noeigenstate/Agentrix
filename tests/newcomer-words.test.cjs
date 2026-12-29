// What a new user reads from the main process: a member's task title, the question before a project goes, and no notice about older versions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { translate, en } = require('../electron/i18n.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const dispatch = require('../integration/dispatch.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newcomer-words-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The title a member's run gets, on this computer and on a server.
async function titles(t, name, language) {
  const root = temp(t), cwd = path.join(root, 'repo'), bootstrapFile = path.join(root, 'dispatch.json'), role = { id: 'docs', name, agent: 'codex', access: 'read' }, seen = [];
  fs.mkdirSync(cwd); initMemoryTestGit(cwd);
  fs.writeFileSync(bootstrapFile, JSON.stringify({ format: 'agentrix.bootstrap', version: 1, projectId: 'pane', projectPath: cwd, sessionKey: 'fixture-key', pipeName: 'fixture' }), { mode: 0o600 });
  t.mock.method(dispatch, 'startDetached', async (argv, options) => {
    options.store.create({ id: randomUUID(), argv, cwd, createdAt: 1 });
    await options.beforeLaunch();
    seen.push(argv[argv.indexOf('--title') + 1]);
  });
  const launch = createRoomLaunch({ integrationDir: path.resolve(__dirname, '../integration'), tempRoot: root, current: () => true, report() {}, unadmit() {},
    ...(language && { translate: (text, values) => translate(language, text, values) }), admit: (_room, run) => { seen.push(run.title); return true; },
    async remoteLaunch(_room, payload) { seen.push(payload.title); return { status: 'started', runId: payload.runId }; } });
  for (const room of [{ cwd, project: { kind: 'local' }, session: { agent: 'codex', bootstrapFile } }, { cwd: '/srv', project: { kind: 'ssh' }, session: {} }]) {
    await launch({ ...room, runs: [], roles: [role] }, role, { messageId: randomUUID(), text: 'x' });
  }
  t.mock.restoreAll();
  assert.equal(seen.length, 4);
  return [...new Set(seen)];
}

test('a member’s task title is in the app’s language, the same here and on a server', async t => {
  assert.deepEqual(await titles(t, '产品', 'zh'), ['产品 · 回答主人']);
  assert.deepEqual(await titles(t, '产品'), ['产品 · 回答主人']);
  // Until en.json has it, the phrase itself stands in.
  assert.deepEqual(await titles(t, '产品', 'en'), [`Product · ${en['回答主人'] ?? '回答主人'}`]);
  assert.deepEqual(await titles(t, 'My helper', 'en'), [`My helper · ${en['回答主人'] ?? '回答主人'}`]);
});

test('removing a project asks about the project and says why in one sentence; closing one terminal keeps its words', async () => {
  const project = { id: 'p', name: 'x' }, asked = [], sessions = new Map();
  let roles = 0;
  const { confirmTerminalClose } = createCloseGuards({ sessions, findProject: () => project, getWindow() {}, openRoles: async () => roles, t: (text, values) => translate('zh', text, values),
    dialog: { showMessageBox: async (_window, { message, detail }) => { asked.push([message, ...detail.split('\n')]); return { response: 0 }; } } });
  const remove = async (live, count, conversations) => {
    sessions.clear(); roles = count;
    live.forEach((agent, index) => sessions.set(String(index), { projectId: 'p', status: 'shell', agent }));
    const left = await confirmTerminalClose('p', '移除', true, () => conversations);
    return asked.length ? asked.pop() : left;
  };
  const says = why => ['移除项目“x”？', '项目文件会保留，以后可以重新添加。', why];
  assert.equal(await remove([], 0, false), true, 'an idle project goes at once');
  assert.deepEqual(await remove(['claude', 'claude'], 0, false), says('还在运行的会停下：Claude Code。'));
  assert.deepEqual(await remove(['claude', undefined], 2, false), says('还在运行的会停下：Claude Code、命令行窗口、2 个角色。'));
  assert.deepEqual(await remove([], 2, false), says('2 个角色正在做任务，会一起停掉，做了一半的改动会留在文件里。'));
  assert.deepEqual(await remove([], 0, true), says('它的 Antigravity 对话会被永久删除，无法恢复。'));
  assert.deepEqual(await remove([undefined], 0, true), says('还在运行的会停下：命令行窗口；它的 Antigravity 对话也会被永久删除，无法恢复。'));
  await confirmTerminalClose('0', '关闭');
  assert.deepEqual(asked, [['关闭“x”的 1 个终端？', '所选终端内运行中的命令会被结束。项目文件会保留。']]);
});

test('the notice about role permissions reaches those who update, never a new installation', t => {
  const root = temp(t), file = path.join(root, 'workspace.json'), folder = path.join(root, 'code');
  fs.mkdirSync(folder);
  const fresh = new WorkspaceStore(file), { id } = fresh.add(folder).project;
  fresh.queueRolePermissionsNotice(id);
  assert.equal(fresh.pendingRolePermissionsNotice, null);
  const later = new WorkspaceStore(file);
  later.queueRolePermissionsNotice(id);
  assert.equal(later.pendingRolePermissionsNotice, null, 'nor at a later start');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete saved.settings.rolePermissionsNoticeSeen;
  fs.writeFileSync(file, JSON.stringify(saved));
  const updated = new WorkspaceStore(file);
  updated.queueRolePermissionsNotice(id);
  assert.deepEqual(updated.pendingRolePermissionsNotice, { projectId: id, terminalId: id });
});
