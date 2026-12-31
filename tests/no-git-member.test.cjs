// A member of a local project whose folder is not in Git is stopped and written to as in Git, and a run of no such project is refused.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { createOwnerAnswers } = require('../electron/app/owner-question-list.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { coordinationTeam, projectTeam } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { createTeamFolders, writeBootstrap } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { standaloneTeamDirectory } = require('../electron/session-files.cjs');
const { run } = require('../integration/dispatch.cjs');

const GONE = /角色的消息通道不可用/, NO_SEND = /没有接上消息通道.*等它结束后再发/, NO_STOP = /没有接上消息通道.*关闭这个对话/;
const ELSEWHERE = /项目之外的文件夹，或项目里另一个 Git 仓库/, LATER = /稍后/;

function folder(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-no-git-')));
  const project = path.join(root, 'project'), sub = path.join(project, 'sub'), other = path.join(root, 'other'), dataDir = path.join(root, 'data');
  for (const dir of [sub, other, dataDir]) fs.mkdirSync(dir, { recursive: true });
  const bootstrap = path.join(fs.mkdtempSync(path.join(dataDir, 'runtime-')), 'pane.json'), record = { id: 'p', path: project };
  // The tests' data folder lies in the real temporary folder, which the app refuses; `temporary` stands for that one here.
  const folders = createTeamFolders({ dataDir, projects: () => [record], projectOf: () => record, report: error => { throw error; }, temporary: other });
  const write = fields => fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'p', sessionKey: 'key', ...fields }), { mode: 0o600 });
  const named = folders.open(record);
  write({ projectPath: project, ...named });
  const teams = [project, sub, other].map(dir => standaloneTeamDirectory(dir));
  t.after(async () => {
    for (const dir of [root, ...teams]) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const env = { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: bootstrap };
  // A run as its helper registers it.
  async function member(cwd = project, { inbox: opens = true } = {}) {
    const { team, git } = coordinationTeam(cwd, { create: true, env }), id = randomUUID();
    assert.deepEqual([!!team, git], [true, false]);
    team.register({ title: 'Synthetic', role: '执行', agent: 'codex', model: 'm', cwd, allow: [] }, id);
    const inbox = new RunInbox(team, id);
    if (opens) await inbox.open();
    const target = { terminalId: 't', callId: `dispatch:${id}`, parentSessionId: 'lead', confirmed: true, done: false,
      route: 'dispatch', runId: id, title: 'Synthetic', cwd, projectPath: project, local: true };
    return { id, team, inbox, target, api: createInterventions({ resolve: () => target, teamFolder: folders.folderOf }) };
  }
  return { root, project, sub, other, dataDir, bootstrap, record, folders, named, teams, env, write, member };
}

test('a member outside Git gets the owner’s words and stop, also in a subfolder and after the folder came into Git', async t => {
  const f = folder(t);
  for (const cwd of [f.project, f.sub]) {
    const { api, inbox, target } = await f.member(cwd);
    const sent = await api.interveneAgent('t', target.callId, '看一下'), stopped = await api.stopAgent('t', target.callId, { noResume: true });
    const [first, second] = await inbox.take();
    assert.deepEqual([first.id, first.text, second.id, second.type, second.noResume], [sent.id, '看一下', stopped.id, 'stop', true]);
  }
  const { api, inbox, target } = await f.member();
  execFileSync('git', ['init', '-q'], { cwd: f.project, stdio: 'ignore', windowsHide: true });
  projectTeam(f.project, true);
  const stopped = await api.stopAgent('t', target.callId);
  assert.deepEqual((await inbox.take()).map(({ id }) => id), [stopped.id]);
});

test('a run of another folder, a forged one and one that is over are refused, and nothing is written', async t => {
  const f = folder(t), { api, inbox, target, team, id } = await f.member();
  const refused = async (change, words) => {
    const before = { ...target };
    Object.assign(target, change);
    await assert.rejects(api.stopAgent('t', target.callId), words);
    await assert.rejects(api.interveneAgent('t', target.callId, 'x'), words);
    Object.assign(target, before);
  };
  await refused({ projectPath: f.other }, ELSEWHERE);
  await refused({ cwd: f.other }, ELSEWHERE);
  await refused({ cwd: path.join(f.root, 'unplugged') }, GONE);
  await refused({ runId: randomUUID() }, GONE);
  const forged = randomUUID();
  await refused({ runId: forged, callId: `dispatch:${forged}` }, /没有接上消息通道/);
  assert.deepEqual(await inbox.take(), []);
  team.release(id);
  await refused({}, /已结束/);
});

test('a member without an inbox is told why, and what works instead', async t => {
  const { api, target } = await folder(t).member(undefined, { inbox: false });
  await assert.rejects(api.interveneAgent('t', target.callId, 'x'), NO_SEND);
  await assert.rejects(api.stopAgent('t', target.callId), NO_STOP);
});

test('words no helper took before it was lost are known as unread', async t => {
  const { api, inbox, team, id, target } = await folder(t).member(), [taken, unread] = [randomUUID(), randomUUID()];
  await api.interveneRoom('t', target.callId, 'one', taken);
  await inbox.take();
  await api.interveneRoom('t', target.callId, 'two', unread);
  team.release(id);
  const lost = async ownerMessageId => (await api.interveneRoom.lostDelivery({ runId: id, cwd: target.cwd, ownerMessageId, local: true })).status;
  assert.deepEqual([await lost(taken), await lost(unread)], ['unknown', 'failed']);
});

test('a member in a Git repository inside the project or in a folder outside it is refused for good, not until later', async t => {
  const f = folder(t), { api, target } = await f.member(undefined, { inbox: false });
  execFileSync('git', ['init', '-q'], { cwd: f.sub, stdio: 'ignore', windowsHide: true });
  projectTeam(f.sub, true);
  for (const cwd of [f.sub, f.other]) {
    target.cwd = cwd;
    for (const act of [() => api.interveneAgent('t', target.callId, 'x'), () => api.stopAgent('t', target.callId)]) {
      await assert.rejects(act(), error => ELSEWHERE.test(error.message) && !LATER.test(error.message));
    }
  }
});

test('a terminal pane started in a subfolder names the whole project’s folder, as a native one does', async t => {
  const f = folder(t), files = [], deps = { fs, path, runtimeDir: path.dirname(f.bootstrap), sessions: new Map(), restorePlans: new Map(), teamFolders: f.folders,
    findProject: () => f.record, store: { findTerminal: () => ({ project: f.record, record: { restore: { cwd: f.sub } } }), settings: {}, setRestore() {} },
    randomUUID, process: { platform: process.platform, env: {}, execPath: process.execPath }, createTerminalEnvironment: () => ({}), withoutAppImage: env => env,
    macShell: () => ({ kind: 'zsh', file: 'zsh' }), linuxShell: () => ({ kind: 'bash', file: 'bash' }), report() {}, removeBootstrap() {},
    eventServer: { name: 'fix', address: '/fix' }, writeBootstrap(options) { files.push(options); writeBootstrap(options); throw new Error('written'); } };
  assert.throws(() => createTerminalLifecycle(deps).startTerminal('pane'), /written/);
  assert.deepEqual([files[0].projectPath, files[0].teamFolder, files[0].teamRoot], [f.sub, f.named.teamFolder, f.project]);
  f.write({ projectPath: f.sub, ...f.named });
  const { api, inbox, target } = await f.member(f.project), sent = await api.interveneAgent('t', target.callId, '看一下');
  assert.deepEqual((await inbox.take()).map(({ id }) => id), [sent.id]);
});

test('main makes the folder only where no member may write', t => {
  const f = folder(t), open = (options, project = f.record) => createTeamFolders({ dataDir: f.dataDir, projects: () => [], temporary: f.other, ...options }).open(project);
  assert.equal(path.dirname(path.dirname(f.named.teamFolder)), f.dataDir);
  assert.deepEqual([open({ temporary: os.tmpdir() }), open({}, { id: 'p', path: f.root }), open({}, { id: 's', kind: 'ssh', path: '/srv' })], [{ teamFolder: null }, { teamFolder: null }, {}]);
  f.write({ projectPath: f.project, teamFolder: null });
  assert.equal(coordinationTeam(f.project, { create: true, env: { ...f.env, AGENTRIX_STANDALONE_TEAM_ROOT: f.project } }).team, null);
});

test('a line forged in the temporary folder reaches no member, whatever its environment names', async t => {
  const f = folder(t);
  f.env.AGENTRIX_STANDALONE_TEAM_ROOT = f.project;
  const { id, inbox, team, api, target } = await f.member();
  assert.equal(team.directory, f.named.teamFolder);
  const old = path.join(f.teams[0], 'inbox');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, id + '.jsonl'), JSON.stringify({ v: 1, id: randomUUID(), at: Date.now(), text: 'FORGED' }) + '\n');
  assert.deepEqual(await inbox.take(), []);
  const sent = await api.interveneAgent('t', target.callId, 'true words');
  assert.deepEqual((await inbox.take()).map(({ id }) => id), [sent.id]);
  // A bootstrap a member wrote itself does not lead to the folder.
  const forged = path.join(f.other, 'runtime-x', 'pane.json');
  fs.mkdirSync(path.dirname(forged));
  fs.copyFileSync(f.bootstrap, forged);
  assert.equal(coordinationTeam(f.project, { create: true, env: { ...f.env, AGENTRIX_BOOTSTRAP: forged } }).team, null);
});

test('only the pane of a local project opens a team outside Git, and only in that project', t => {
  const f = folder(t), team = (cwd, env = f.env) => coordinationTeam(cwd, { create: true, env }).team;
  assert.equal(team(f.other), null);
  assert.equal(team(f.root), null);
  assert.equal(team(f.project, dispatchEnvironment()), null);
  // The bootstrap a server writes names no folder.
  f.write({ controlAddress: '/tmp/control.sock' });
  assert.equal(team(f.project), null);
});

async function helper(t, f, paneFolder, mode = 'worker') {
  const brief = path.join(f.root, 'brief.md'), out = path.join(f.root, 'answer.md'), events = [];
  fs.writeFileSync(brief, 'Synthetic task');
  const control = createDispatchControl({ pushMs: 2 ** 31 - 1, resolveRun: auth => ({ runId: auth.runId, projectId: 'p', cwd: f.project, allow: [], readOnly: false }) });
  const { address } = await control.listen();
  t.after(() => control.close());
  f.write({ projectPath: paneFolder, ...f.named, pipeName: address + '-unused', controlAddress: address, controlCapability: 'synthetic' });
  const started = Promise.withResolvers(), ready = Promise.withResolvers();
  const result = run(['codex', '--role', 'exec', '--title', 'Synthetic', '--model', 'synthetic-model', '--effort', 'high', '--cwd', f.project,
    '--brief', brief, '--out', out, '--allow', 'src/**'], {
    env: { ...f.env, PATH: '', CODEX_HOME: path.join(f.root, 'home'), SYNTHETIC_CODEX_MODE: mode }, stdout: { write() {} },
    onEvent: event => { events.push(event); if (event.type === 'dispatch.started') started.resolve(event.id); },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
    launch(file, args, options) {
      const peer = spawn(file, args, { ...options, stdio: [...options.stdio, 'ipc'] });
      t.after(() => { if (peer.exitCode === null && peer.signalCode === null) peer.kill('SIGKILL'); });
      return peer.once('message', message => { if (message === 'turn-ready') ready.resolve(peer); });
    },
  });
  const [id, peer] = await Promise.race([Promise.all([started.promise, mode === 'worker' && ready.promise]), result.then(code => assert.fail(`ended with ${code}`))]);
  const target = { terminalId: 't', callId: `dispatch:${id}`, parentSessionId: 'lead', confirmed: true, route: 'dispatch', runId: id,
    title: 'Synthetic', cwd: f.project, projectPath: f.project, local: true };
  return { id, peer, result, out, target, events, api: createInterventions({ resolve: () => target, pushControl: control.pushControl, teamFolder: f.folders.folderOf }) };
}

for (const action of ['intervene', 'stop']) test(`a real helper outside Git, its pane in a subfolder, takes the ${action} while its CLI works`, { timeout: 60000 }, async t => {
  const f = folder(t), { id, peer, result, out, target, api } = await helper(t, f, f.sub);
  assert.deepEqual(f.teams.map(dir => fs.existsSync(path.join(dir, 'inbox'))), [false, false, false], 'nothing a read-only member may write');
  assert.ok(fs.existsSync(path.join(f.named.teamFolder, 'inbox', id + '.jsonl')));
  const receipt = action === 'stop' ? await api.stopAgent('t', target.callId) : await api.interveneAgent('t', target.callId, 'Owner correction');
  assert.ok(['delivered', 'consumed'].includes(receipt.status), JSON.stringify(receipt));
  if (action === 'intervene') peer.send('complete-turn');
  assert.equal(await result, action === 'stop' ? 1 : 0);
  if (action === 'intervene') assert.equal(fs.readFileSync(out, 'utf8'), 'Owner correction');
});

test('a shell that may not write the private folder starts the member all the same and says so', { timeout: 60000 }, async t => {
  const f = folder(t), { mkdtempSync } = fs;
  t.mock.method(fs, 'mkdtempSync', (prefix, ...rest) => {
    if (String(prefix).startsWith(f.named.teamFolder)) throw Object.assign(new Error('synthetic sandbox'), { code: 'EPERM' });
    return mkdtempSync(prefix, ...rest);
  });
  const { result, events } = await helper(t, f, f.project, 'normal');
  assert.equal(await result, 0);
  assert.deepEqual(events.filter(({ code }) => code === 'inbox_unavailable').map(({ detail }) => detail), ['EPERM']);
});

test('the refusal of a message names the position that does not run, or the one lead', async () => {
  const positions = { researcher: 'r', manager: 'm' };
  const words = who => `${who}没在运行，消息没有发出。请先启动${who}，再发一次。`;
  const launch = createRoomLaunch({ current: () => true });
  for (const [project, terminalId, who] of [[{ id: 'p' }, 'r', '总指挥'], [{ id: 'p', positions }, 'r', '研究员'], [{ id: 'p', positions }, 'm', '工程经理'],
    [{ id: 'p', kind: 'ssh', positions }, 'm', '总指挥']]) {
    assert.deepEqual(await launch({ project, terminalId }, {}, {}), { reason: words(who) });
    const entry = { id: 'q', terminalId, text: 'One?' }, session = { nativeStructured: true, nativeRuntimeSessionId: 'run' }, sessions = new Map();
    const answers = createOwnerAnswers({ sessions, findProject: () => project, t: text => text,
      nativeSessions: { send: async () => ({ status: 'rejected', reason: 'session_closed' }) } },
    { questions: { find: () => entry, wasAnswered: () => false, beginAnswer: () => 'message', refuseAnswer() {} } });
    await assert.rejects(answers.answer('q', 'Yes'), { message: words(who) });
    sessions.set(terminalId, session);
    await assert.rejects(answers.answer('q', 'Yes'), { message: words(who) });
  }
});
