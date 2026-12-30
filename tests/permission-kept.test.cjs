require('./fixtures/team-isolation.cjs');
// What the owner chose with /permissions stays with its Codex conversation when it is stricter than Settings, and Settings decide everywhere else.
// The real store, host inputs, router and Codex runtime run over an in-process stand-in of the app-server that remembers what each thread last ran with.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');

const POLICIES = { full: ['dangerFullAccess', 'never'], config: ['readOnly', 'on-request'], ask: ['workspaceWrite', 'on-request'] };
const SANDBOXES = { 'danger-full-access': 'full', 'workspace-write': 'ask' };

// `threads`: what each thread runs with now, by name. A resume that names no policy brings that back, as Codex does.
// `server.configured`: what config.toml allows, [sandbox, approvals]; `server.profile`: the permission profile it names.
function codexServer(threads, server) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.kill = () => { if (child.exitCode !== null) return; child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); };
  const send = message => child.stdout.write(`${JSON.stringify(message)}\n`);
  const answer = ({ id, method, params: p = {} }) => {
    const policies = { ...POLICIES, config: server.configured ?? POLICIES.config };
    // How a Codex that has the method answers the capability probe.
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !p.threadId) return send({ id, error: { code: -32602, message: 'missing threadId' } });
    if (server.refuse === method) return send({ id, error: { code: -32601, message: 'unknown method' } });
    let result = {};
    if (method === 'initialize') result = { userAgent: 'codex/0.167.0' };
    else if (method === 'thread/start' || method === 'thread/resume') {
      const thread = p.threadId ?? randomUUID(), runs = SANDBOXES[p.sandbox] ?? (p.threadId ? threads.get(thread) : 'config');
      if (!p.ephemeral) threads.set(thread, runs);
      const [type, approvalPolicy] = policies[runs];
      result = { thread: { id: thread, turns: [], status: { type: 'idle' }, ephemeral: p.ephemeral === true }, cwd: p.cwd, model: 'gpt-6.1-sol',
        reasoningEffort: 'high', serviceTier: null, approvalPolicy, approvalsReviewer: 'user', sandbox: { type },
        activePermissionProfile: runs === 'config' && server.profile ? { id: server.profile, extends: null } : null };
    } else if (method === 'thread/turns/list') result = { data: [], nextCursor: null, backwardsCursor: null };
    send({ id, result });
    if (method !== 'thread/settings/update') return;
    const runs = p.permissions ? 'config' : Object.keys(policies).find(name => policies[name][0] === p.sandboxPolicy.type && policies[name][1] === p.approvalPolicy);
    threads.set(p.threadId, runs);
    send({ method: 'thread/settings/updated', params: { threadId: p.threadId, threadSettings: { approvalPolicy: p.approvalPolicy, approvalsReviewer: 'user', sandboxPolicy: { type: policies[runs][0] } } } });
  };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const line of bytes.toString().trim().split('\n')) { const request = JSON.parse(line); if (request.id != null) queueMicrotask(() => answer(request)); }
    done();
  } });
  return child;
}

// The app over one workspace file: `restart` closes it and starts it again from what the file holds.
async function app(t, { settings = 'full', kind = 'local' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-kept-')), file = path.join(root, 'workspace.json');
  const f = { file, threads: new Map(), server: {}, children: [] };
  t.after(async () => { await f.router.close(); f.store.flushRestore(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const store = new WorkspaceStore(file);
  const { project } = kind === 'ssh' ? store.addSSH({ host: 'server', path: '/srv/project' }) : store.add(root);
  store.updateSettings({ codexPermissions: settings });
  const spawn = () => { const child = codexServer(f.threads, f.server); f.children.push(child); return child; };
  const boot = () => {
    f.store = new WorkspaceStore(file);
    const deps = { store: f.store, sessions: new Map(), nativeSpecs: new Map(), runtimeDir: root, platform: 'linux', randomUUID, integrationDir: root,
      findProject: id => f.store.findTerminal(id).project, disposeTerminal() {}, writeBootstrap: () => null, handoffFile: () => '', startupNote: () => '',
      createTerminalEnvironment: () => ({ CODEX_HOME: root, PATH: '' }), withoutAppImage: env => env };
    Object.assign(deps, createHostInputs(deps));
    const codex = createCodexRuntime({ platform: 'linux', optionsHome: root, resolveExecutable: async () => 'fake-only', spawnProcess: spawn,
      launchRemote: async () => ({ cwd: '/srv/project', hosts: [], child: Object.assign(spawn(), { remote: true, remoteScope: 'server' }) }) });
    f.router = createRouter({ codex, claude: { facts: () => [] }, settings: { get: () => ({}) }, emit() {}, resolveSpec: deps.nativeSpec, reconnectOptions: { delays: [0] },
      ownerPermissions: agent => adapterOf(agent).nativePolicy.permissions(f.store.settings).permissions,
      saveSession: (id, { agent, providerSessionId }) => f.store.setRestore(id, { terminal: true, codex: true, agent, threadId: providerSessionId }),
      earlierConversations: async () => [...f.threads.keys()], listEarlier: async () => ({ sessions: [...f.threads.keys()].map(id => ({ id, at: 1 })) }) });
  };
  boot();
  return Object.assign(f, { pane: project.id,
    session: (pane = f.pane) => f.router.snapshot(pane).runtimeSessionId, thread: (pane = f.pane) => f.router.providerSessionId(pane),
    start: (resume, pane = f.pane) => f.router.start(pane, { agent: 'codex', resume }),
    choose: permissions => f.router.runOptions(f.pane, f.session(), { permissions }),
    async restart(change) { await f.router.close(); boot(); if (change) f.store.updateSettings({ codexPermissions: change }); await f.start(true); },
    // Told to the owner and really used, which must be one: the name of both.
    async runs(pane = f.pane) {
      const told = (await f.router.runOptions(pane, f.session(pane), {})).permissions;
      assert.equal(f.threads.get(f.thread(pane)), told, 'what is shown is what is used');
      return told;
    } });
}

for (const chosen of ['ask', 'config']) test(`"${chosen}", stricter than Settings, comes back with its conversation; a new one takes Settings`, async t => {
  const f = await app(t);
  await f.start(false);
  const thread = f.thread();
  await f.choose(chosen);
  await f.restart();
  assert.deepEqual([f.thread(), await f.runs()], [thread, chosen]);
  await f.router.newConversation(f.pane, f.session());
  assert.equal(await f.runs(), 'full');
  await f.router.openHistory(f.pane, f.session(), thread);
  assert.deepEqual([f.thread(), await f.runs()], [thread, chosen], 'opened again from the history');
  await f.router.forget(f.pane);
  f.store.removeTerminal(f.pane);
  const other = f.store.addTerminal(f.pane);
  f.store.setRestore(other, { agent: 'codex', threadId: thread });
  await f.start(true, other);
  assert.equal(await f.runs(other), chosen, 'opened again in another pane');
});

test('a looser choice ends with the session and takes the kept one with it', async t => {
  const f = await app(t, { settings: 'config' });
  await f.start(false);
  await f.choose('ask');
  await f.choose('full');
  assert.equal(await f.runs(), 'full');
  await f.restart();
  assert.equal(await f.runs(), 'config', 'Codex itself would bring the full access back');
});

test('Settings win once they are stricter than the kept choice, which stands again when they are loosened', async t => {
  const f = await app(t);
  await f.start(false);
  await f.choose('config');
  await f.restart('ask');
  assert.equal(await f.runs(), 'ask');
  await f.restart('full');
  assert.equal(await f.runs(), 'config');
  await f.choose('full');
  assert.equal(Object.hasOwn(JSON.parse(fs.readFileSync(f.file, 'utf8')), 'threadPermissions'), false);
  await f.restart();
  assert.equal(await f.runs(), 'full');
});

test('a Codex that refuses the configured permissions stops the resume instead of running with more than is shown', async t => {
  const f = await app(t);
  await f.start(false);
  f.server.refuse = 'thread/settings/update';
  await assert.rejects(f.restart('config'), /不支持在会话中切换权限/);
  f.server.refuse = null;
  await f.start(true);
  assert.equal(await f.runs(), 'config');
});

for (const [allows, configured, runs, profile] of [
  ['writes nothing', ['readOnly', 'never'], 'config'],
  ['asks before every command', ['workspaceWrite', 'untrusted'], 'config'],
  ['has a profile of its own', ['workspaceWrite', 'on-request'], 'config', 'mine'],
  ['allows as much', ['workspaceWrite', 'on-request'], 'ask', ':workspace'],
  ['allows more', ['dangerFullAccess', 'never'], 'ask'],
]) test(`under "config", a kept "ask" opens as "${runs}" where the configuration ${allows}`, async t => {
  const f = await app(t, { settings: 'config' });
  Object.assign(f.server, { configured, profile });
  await f.start(false);
  const thread = f.thread();
  await f.choose('ask');
  await f.restart();
  assert.deepEqual([f.thread(), await f.runs()], [thread, runs]);
  await f.router.newConversation(f.pane, f.session());
  await f.router.openHistory(f.pane, f.session(), thread);
  assert.deepEqual([f.thread(), await f.runs()], [thread, runs], 'opened again from the history');
  Object.assign(f.server, { configured: ['dangerFullAccess', 'on-request'], profile: null });
  await f.restart();
  assert.equal(await f.runs(), 'ask', 'the choice stands once the configuration allows more');
});

test('a kept choice does not open where the configuration cannot be read, and says why', async t => {
  const f = await app(t, { settings: 'config' });
  await f.start(false);
  const thread = f.thread();
  await f.choose('ask');
  await f.router.close();
  f.threads.set(thread, 'config');
  f.server.refuse = 'thread/start';
  await assert.rejects(f.restart(), /不支持在会话中切换权限/);
  f.server.refuse = null;
  for (const unread of [[undefined, 'on-request'], ['somethingNew', 'on-request'], ['workspaceWrite', undefined]]) {
    f.server.configured = unread;
    await assert.rejects(f.restart());
  }
  assert.equal(f.threads.get(thread), 'config', 'nothing gave the thread more');
  f.server.configured = null;
  await f.restart();
  assert.deepEqual([f.thread(), await f.runs()], [thread, 'config']);
});

test('a lost connection leaves "ask" chosen in this session, and a kept one within the configuration', async t => {
  const f = await app(t, { settings: 'config', kind: 'ssh' });
  const drop = () => { f.children.at(-1).kill(); return f.router.settled(); };
  await f.start(false);
  await f.choose('ask');
  await drop();
  assert.equal(await f.runs(), 'ask');
  f.store.setRestore(f.pane, { agent: 'codex', threadId: f.thread() });
  await f.restart();
  assert.equal(await f.runs(), 'config');
  await drop();
  assert.equal(await f.runs(), 'config');
});

test('a choice made before the first message goes on to the thread a lost connection is replaced with', async t => {
  const f = await app(t, { kind: 'ssh' });
  await f.start(false);
  const first = f.thread();
  await f.choose('ask');
  f.children.at(-1).kill();
  await f.router.settled();
  const thread = f.thread();
  assert.notEqual(thread, first);
  assert.equal(await f.runs(), 'ask');
  f.store.setRestore(f.pane, { agent: 'codex', threadId: thread });
  await f.restart();
  assert.deepEqual([f.thread(), await f.runs()], [thread, 'ask']);
});

test('the file keeps the version and the restore records an older app reads, and an unknown stored value is the strictest', async t => {
  const f = await app(t);
  await f.start(false);
  const thread = f.thread();
  await f.choose('config');
  const saved = JSON.parse(fs.readFileSync(f.file, 'utf8'));
  assert.deepEqual([saved.version, saved.threadPermissions], [2, { [thread]: 'config' }]);
  assert.deepEqual(saved.projects[0].restore, { terminal: true, codex: true, cwd: null, threadId: thread });
  for (const [stored, runs] of [['stricter-still', 'ask'], [null, 'ask'], ['config', 'config']]) {
    await f.router.close();
    fs.writeFileSync(f.file, JSON.stringify({ ...saved, threadPermissions: { [thread]: stored, 'not a thread': 'ask' } }));
    await f.restart();
    assert.equal(await f.runs(), runs);
    assert.deepEqual([...f.store.threadPermissions.keys()], [thread]);
  }
  for (const threadPermissions of [null, 'ask', 7, []]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...saved, threadPermissions }));
    assert.deepEqual([new WorkspaceStore(f.file).readOnly, new WorkspaceStore(f.file).threadPermissions.size], [false, 0]);
  }
});
