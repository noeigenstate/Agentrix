// Closing a conversation or removing its project ends the roles it dispatched, and what they started; nobody else's.
const { dispatchEnvironment } = require('./fixtures/team-isolation.cjs');
const { test, resources, removeTree } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const { execFile, execFileSync, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createCloseRoles } = require('../electron/app/close-roles.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createCloseGuards, createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { bindRoleConversation, leadRunRegistry, retireRoleConversation } = require('../electron/features/agents/lead-runs.cjs');
const { registerRoleStarts } = require('../electron/features/resources/role-starts.cjs');
const { createTeamFolders } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const dispatch = require('../integration/dispatch.cjs');
const { waitFor } = require('../scripts/wait.mjs');
const { dispatchWithClaudeRole, finishRole, writeBootstrap } = require('./helpers/fake-claude-role.cjs');

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const SLOW = { timeout: 60000 };
// Start times as ps gives them.
const BORN = 'Mon Dec 28 10:00:00 2026', LATER = 'Mon Dec 28 10:00:09 2026';
const ROLE_TEXT = '{count} 个角色正在做任务，会一起停掉，做了一半的改动会留在文件里。';
// The synthetic Codex, holding its turn unless ROLE_MODE says otherwise, with a program of its own that detached itself.
const CLI = `if (!process.argv.includes('--version')) {
  const program = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'],
    { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' });
  require('node:fs').writeFileSync(process.argv[2], String(program.pid)); program.unref();
}
process.env.SYNTHETIC_CODEX_MODE = process.env.ROLE_MODE || 'hold';
require(${JSON.stringify(require.resolve('./fixtures/codex-app-server.cjs'))});`;

// The mode 'stubborn' ignores the signal that asks it to end, and has a program in a process group of its own.
const HELPER = `const program = process.argv[3] === 'stubborn' && require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'],
  { stdio: 'ignore', windowsHide: true, detached: true });
if (program) process.on('SIGTERM', () => {});
const server = require('node:net').createServer(socket => socket.end(process.argv[2]));
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port, startedAt: Date.now() - Math.floor(process.uptime() * 1000), program: program.pid },
  () => { while (process.argv[3] === 'hung'); }));`;
// Ends the process and then reports what taskkill does when part of the tree was gone before it.
const endedYetFailed = async pid => { process.kill(pid, 'SIGKILL'); throw new Error('There is no running instance of the task.'); };

// The app's panes over the real lifecycle. Each pane is a native conversation whose CLI is gone once `leads` lets it go.
function app(t, { git = true, kind = 'local', extra = {}, closing } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-close-roles-'))), repo = path.join(root, 'repo');
  const lifetime = resources(t);
  lifetime.defer('remove folder', () => removeTree(root));
  const runtime = fs.mkdtempSync(path.join(root, 'runtime-')), cli = path.join(root, 'cli.cjs');
  fs.mkdirSync(repo); fs.writeFileSync(cli, CLI);
  if (git) execFileSync('git', ['init', '--quiet', '--template='], { cwd: repo, windowsHide: true });
  const project = { id: 'a', kind, path: repo, name: 'x', terminals: [{ id: 'b' }] }, sessions = new Map(), logs = [], events = [], started = [];
  const host = { fs, path, sessions, nativeSpecs: new Map(), AgentCalls, readingHistory: { close() {} }, routing: { endSession() {} }, clearTimeout,
    store: { projects: [project], findTerminal: id => ({ project, record: { id } }), setRestore() {} }, disposeDispatchInbox() {}, broadcast() {}, quitting: false,
    restorePlans: new Map(), startupErrors: new Map(),
    loadTeamLocator: () => require('../electron/features/team/team-locate.cjs'), diagnosticLog: { record: entry => logs.push(entry) },
    discardRoleEnds: id => retireRoleConversation(root, id), nativeSessions: { forget: async id => { events.push(`forget ${id}`); } }, report: assert.ifError, t: text => text, ...extra };
  t.mock.method(console, 'warn', () => {});
  Object.assign(host, { controlMemory: { recordControl() {}, recordControlFact: async () => true }, loadDispatch: () => dispatch });
  Object.assign(host, createTerminalLifecycle(host), closing && { closeRoles: createCloseRoles(host, closing) });
  // `f.folder`: the project's private folder outside Git, for the receipts of the roles begun from then on.
  const store = () => dispatch.detachedRuns(repo, true, team() ?? (f.folder ? { directory: f.folder, apart: true } : null));
  const team = () => git ? require('../electron/features/team/team.cjs').projectTeam(repo, true) : null;
  function pane(id, { listed = [], shown = [], remote, cwd = repo } = {}) {
    const s = { projectId: 'a', terminalId: id, status: 'codex', sessionId: randomUUID(), sessionKey: randomUUID(), nativeStructured: true, agent: 'codex',
      bootstrapFile: path.join(runtime, `${id}.json`), gate: { dispose() {} }, remoteConnection: remote, flush() {} };
    s.calls = { local: !remote, dispose() { events.push(`board ${id}`); }, endSession() {},
      calls: new Map(shown.map(run => [run, { key: run, dispatch: true, done: false, title: 'Shown', cwd, sourceAgent: 'codex' }])) };
    fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: id, projectPath: repo, sessionKey: s.sessionKey }), { mode: 0o600 });
    if (!remote) assert.ok(bindRoleConversation(s.bootstrapFile, 'codex', `thread-${id}`).root, 'the pane keeps the lasting list of its conversation');
    const registry = remote ? null : leadRunRegistry(s.bootstrapFile, root, new Map(), Date.now);
    s.list = ids => registry.save(ids.map(run => ({ id: run, cwd: repo, title: 'Listed', agent: 'codex', calledAt: Date.now() })));
    sessions.set(id, s);
    return Promise.resolve(listed.length && s.list(listed)).then(() => s);
  }
  // A role started as the lead's tools start one, its helper a process of its own.
  async function role({ bootstrap, waits = false, mode } = {}) {
    const id = randomUUID(), brief = path.join(root, `${id}.md`), out = path.join(root, `${id}-answer.md`), pidFile = path.join(root, `${id}.pid`);
    fs.writeFileSync(brief, 'Synthetic task');
    const env = { ...dispatchEnvironment(), HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex'),
      ...(bootstrap && { AGENTRIX_BOOTSTRAP: bootstrap }), ...(mode && { ROLE_MODE: mode }) };
    const helper = `const file = ${JSON.stringify(require.resolve('../integration/dispatch.cjs'))}, cli = ${JSON.stringify([cli, pidFile])};
      require(${JSON.stringify(require.resolve('../electron/features/agents/dispatch-control.cjs'))}).runHelper(() => ({ runDetached: (receipt, deps) => require(file).runDetached(receipt,
        { ...deps, resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [...cli, ...args] }) }) }), file, process.argv[1]);`;
    let child;
    const run = dispatch.startDetached(['codex', '--run-id', id, '--role', 'review', '--title', 'Synthetic', '--model', 'synthetic-model', '--effort', 'high', '--read-only',
      '--cwd', repo, '--brief', brief, '--out', out], { env, store: store(), stdout: { write() {} },
      launch: (_file, args, options) => { child = spawn(process.execPath, ['-e', helper, args.at(-1)], options); return child; } });
    lifetime.defer('end helper', () => { if (alive(child.pid)) child.kill('SIGKILL'); });
    const receipt = () => store().readNow(id);
    await waitFor(async () => { const at = await receipt(); return waits ? at?.waiting : at?.started && fs.existsSync(pidFile); }, 'the role at work', 30000);
    if (!waits) started.push(Number(fs.readFileSync(pidFile, 'utf8')));
    return { id, run, receipt, helper: child.pid, program: waits ? null : started.at(-1) };
  }
  // A run whose helper is a bare process: it answers with its token, or hangs with its event loop blocked.
  async function helper({ hung = false, stubborn = false, ...fields } = {}) {
    const id = randomUUID(), token = randomUUID();
    const child = spawn(process.execPath, ['-e', HELPER, id, token, hung ? 'hung' : stubborn ? 'stubborn' : ''], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
    lifetime.child(child);
    const [{ port, startedAt, program }] = await once(child, 'message');
    if (program) lifetime.defer('end program', () => { if (alive(program)) process.kill(program, 'SIGKILL'); });
    store().create({ id, argv: [], source: 'dispatch', cwd: repo, createdAt: Date.now(), helperPid: child.pid, helperStartedAt: startedAt, lease: { port, token }, ...fields });
    return { id, pid: child.pid, program, receipt: () => store().readNow(id) };
  }
  const f = { lifetime, root, repo, runtime, host, project, sessions, logs, events, store, team, pane, role, helper };
  return f;
}
const gone = role => waitFor(async () => (await role.receipt()).settled && !alive(role.helper) && !(role.program && alive(role.program)), 'the role and its program gone', 30000);

test('closing a conversation ends its role and the program it started, another conversation’s role lives on, and removing the project ends that one', SLOW, async t => {
  const f = app(t), [mine, other] = await Promise.all([f.role(), f.role()]);
  const a = await f.pane('a', { listed: [mine.id] });
  await f.pane('b', { shown: [other.id] });
  assert.deepEqual([await f.host.closeRoles.running(['a']), await f.host.closeRoles.running(['a', 'b'])], [1, 2]);
  f.host.disposeTerminal('a');
  assert.equal(f.sessions.has('a'), false, 'the pane is gone at once');
  await gone(mine);
  const { ended } = await mine.receipt();
  assert.deepEqual([ended.reason, ended.stoppedBy, alive(other.helper), alive(other.program)], ['killed', 'owner', true, true]);
  await waitFor(() => !fs.existsSync(a.bootstrapFile), 'the pane’s files gone');
  createPublicState(f.host).disposeProjectTerminals(f.project);
  await gone(other);
  assert.deepEqual([await f.host.closeRoles.running(['a', 'b']), f.logs], [0, []]);
});

test('a role still waiting for system resources ends with its conversation and never starts its CLI', SLOW, async t => {
  const f = app(t), control = createDispatchControl({ resolveRun: auth => ({ runId: auth.runId, projectId: 'a', cwd: f.repo, allow: [], agent: 'codex', readOnly: true, local: true }) });
  const { address } = await control.listen(), bootstrap = path.join(f.root, 'role.json');
  f.lifetime.defer('close control', () => control.close());
  registerRoleStarts({ control, processBudget: { acquire: (_kind, { signal, onWait }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('interrupted'), { code: 'interrupted' })), { once: true });
    onWait({ reason: 'memory', freePercent: 5 });
  }) } });
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'a', sessionKey: 'synthetic-key', controlAddress: address, controlCapability: 'synthetic' }), { mode: 0o600 });
  const role = await f.role({ bootstrap, waits: true });
  await f.pane('a', { listed: [role.id] });
  assert.equal(await f.host.closeRoles.running(['a']), 1);
  f.host.disposeTerminal('a');
  await gone(role);
  assert.deepEqual([(await role.receipt()).ended.reason, fs.existsSync(path.join(f.root, `${role.id}.pid`))], ['killed', false]);
});

test('a role launched but not begun, and one the lead launches as it closes, can no longer begin', async t => {
  const lead = Promise.withResolvers(), f = app(t, { extra: { nativeSessions: { forget: () => lead.promise } } }), store = f.store(), [queued, late] = [randomUUID(), randomUUID()];
  const create = id => store.create({ id, argv: [], source: 'dispatch', cwd: f.repo, createdAt: Date.now(), fenced: true });
  const a = await f.pane('a', { listed: [queued] });
  create(queued);
  assert.equal(await f.host.closeRoles.running(['a']), 1);
  f.host.disposeTerminal('a');
  await a.list([late]); create(late);
  lead.resolve();
  for (const id of [queued, late]) {
    await waitFor(async () => (await store.readNow(id)).settled, 'the run ended');
    assert.deepEqual([(await store.readNow(id)).ended.reason, store.decide(id, 'begun')], ['killed', false]);
  }
  assert.equal(fs.existsSync(a.bootstrapFile), false);
});

test('outside Git, where a role has no inbox, closing ends its helper with all it started', SLOW, async t => {
  const f = app(t, { git: false }), role = await f.role();
  await f.pane('a', { shown: [role.id] });
  f.host.disposeTerminal('a');
  await gone(role);
  assert.deepEqual([(await role.receipt()).ended.reason, f.logs], ['killed', []]);
});

test('outside Git, a role with an inbox is asked through it first, by a Stop of its lead and as its pane closes', SLOW, async t => {
  const f = app(t, { git: false }), control = createDispatchControl({ resolveRun: auth => ({ runId: auth.runId, projectId: 'a', cwd: f.repo, allow: [], agent: 'codex', readOnly: true, local: true }) });
  const { address } = await control.listen(), bootstrap = path.join(f.runtime, 'role.json'), temporary = path.join(f.root, 'other');
  f.lifetime.defer('close control', () => control.close());
  fs.mkdirSync(temporary);
  f.host.teamFolders = createTeamFolders({ dataDir: f.root, projects: () => [f.project], projectOf: () => f.project, report: assert.ifError, temporary });
  const named = f.host.teamFolders.open(f.project);
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'a', projectPath: f.repo, sessionKey: 'synthetic-key', controlAddress: address, controlCapability: 'synthetic', ...named }), { mode: 0o600 });
  // The first one begun before receipts were kept in the private folder.
  const stopped = await f.role({ bootstrap });
  f.folder = named.teamFolder;
  const closed = await f.role({ bootstrap });
  assert.deepEqual([stopped, closed].map(role => fs.existsSync(path.join(f.folder, 'detached', `${role.id}.json`))), [false, true]);
  await f.pane('a', { shown: [stopped.id] }); await f.pane('b', { shown: [closed.id] });
  assert.equal(await f.host.closeRoles.stop('a'), 1);
  f.host.disposeTerminal('b');
  for (const role of [stopped, closed]) {
    await gone(role);
    const { ended } = await role.receipt(), inbox = fs.readFileSync(path.join(named.teamFolder, 'inbox', `${role.id}.jsonl`), 'utf8');
    assert.deepEqual([ended.reason, ended.stoppedBy, JSON.parse(inbox).type], ['killed', 'owner', 'stop']);
  }
  assert.deepEqual(f.logs, []);
});

test('outside Git, a role whose inbox cannot be used is ended at once', SLOW, async t => {
  const f = app(t, { git: false }), role = await f.helper(), folder = path.join(f.root, 'inboxes');
  f.host.teamFolders = { folderOf: () => folder };
  // An inbox without the board of its team.
  fs.mkdirSync(path.join(folder, 'inbox'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(folder, 'inbox', `${role.id}.jsonl`), '');
  await f.pane('a', { shown: [role.id] });
  f.host.disposeTerminal('a');
  await waitFor(async () => (await role.receipt()).settled && !alive(role.pid), 'the role ended', 10000);
  assert.deepEqual([(await role.receipt()).ended.reason, f.logs], ['killed', []]);
});

test('a role that cannot be stopped is logged and holds nothing up, and a process that is not its helper is left alone', async t => {
  const f = app(t, { git: false }), id = randomUUID(), other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  f.lifetime.child(other);
  await f.pane('a', { shown: [id] });
  f.store().create({ id, argv: [], source: 'dispatch', cwd: f.repo, createdAt: Date.now(), helperPid: other.pid, lease: { port: 1, token: randomUUID() } });
  f.host.disposeTerminal('a');
  assert.equal(f.sessions.has('a'), false);
  await waitFor(() => f.logs.length, 'the failed stop logged');
  assert.deepEqual([f.logs[0].event, f.logs[0].runId, alive(other.pid)], ['role_stop_failed', id, true]);
});

for (const git of [true, false]) {
  test(`a helper that is gone gets its receipt though ending it reported an error, and a finish of its own stays (${git ? 'Git' : 'no Git'})`, SLOW, async t => {
    const f = app(t, { git, closing: { stopMs: 300, endTree: endedYetFailed } }), cut = await f.helper();
    const ended = { ...dispatch.detachedEnd(cut.id, { exitCode: 0, reason: 'exit' }), needsDecision: true }, finished = await f.helper();
    await f.store().update(finished.id, { ended: { ...ended, id: finished.id } });
    await f.pane('a', { listed: [cut.id, finished.id] });
    f.host.disposeTerminal('a');
    await waitFor(async () => (await cut.receipt()).settled && (await finished.receipt()).settled, 'both receipts', 15000);
    const [a, b] = [await cut.receipt(), await finished.receipt()];
    assert.deepEqual([a.ended.reason, a.exitCode, b.ended.reason, b.exitCode, b.endedAt, b.needsDecision], ['killed', 1, 'exit', 0, ended.at, true]);
    assert.deepEqual(f.logs.filter(entry => !/did not stop in time/.test(entry.reason)), []);
  });
}

test('outside Git, a role closed as it hands back always ends with a receipt, and what it finished stays finished', { timeout: 120000 }, async t => {
  const f = app(t, { git: false });
  for (let round = 0; round < 5; round++) await Promise.all([0, 20, 60, 120].map(async (offset, n) => {
    const role = await f.role({ mode: 'normal' }), id = `p${round}${n}`;
    await f.pane(id, { shown: [role.id] });
    await new Promise(resolve => setTimeout(resolve, offset));
    const before = await role.receipt();
    f.host.disposeTerminal(id);
    await gone(role);
    const { ended, exitCode } = await role.receipt();
    assert.equal(exitCode, ended.reason === 'killed' ? 1 : 0, ended.reason);
    if (before.ended) assert.deepEqual(ended, before.ended);
  }));
  assert.deepEqual(f.logs, []);
});

test('a role whose stop cannot be sent, the team’s lock being held, is ended when its time is over', SLOW, async t => {
  const f = app(t, { closing: { stopMs: 1500 } }), role = await f.role(), held = Promise.withResolvers();
  await f.pane('a', { listed: [role.id] });
  const lock = f.team().locked(() => held.promise);
  f.host.disposeTerminal('a');
  try { await waitFor(() => !alive(role.helper) && !alive(role.program), 'the role ended with the lock still held', 10000); } finally { held.resolve(); await lock; }
  await gone(role);
  assert.deepEqual([(await role.receipt()).ended.reason, f.logs.length], ['killed', 1]);
});

test('a hung helper is ended once its number, start time and run id prove it; without that proof it is left and logged', SLOW, async t => {
  const f = app(t, { closing: { stopMs: 300 } }), [hung, stranger] = await Promise.all([f.helper({ hung: true }), f.helper({ hung: true, helperStartedAt: 1 })]);
  await f.pane('a', { listed: [hung.id, stranger.id] });
  f.host.disposeTerminal('a');
  await waitFor(async () => (await hung.receipt()).settled && f.logs.some(entry => entry.runId === stranger.id && /identified/.test(entry.reason)), 'one ended, one logged');
  assert.deepEqual([alive(hung.pid), (await hung.receipt()).ended.reason, alive(stranger.pid), !!(await stranger.receipt()).settled], [false, 'killed', true, false]);
});

for (const left of ['removed', 'emptied']) {
  test(`a role whose worktree was ${left} is looked up in its project’s team: only the one at work counts, and closing ends it`, SLOW, async t => {
    const f = app(t, { closing: { stopMs: 300 } }), tree = path.join(f.root, 'tree');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: f.repo, windowsHide: true, stdio: 'pipe' });
    git('commit', '--allow-empty', '--no-gpg-sign', '-m', 'fixture'); git('worktree', 'add', '--quiet', tree);
    const [role, finished] = await Promise.all([f.helper({ cwd: tree }), f.helper({ cwd: tree })]);
    await f.store().update(finished.id, { settled: true, exitCode: 0, endedAt: Date.now(), ended: dispatch.detachedEnd(finished.id, { exitCode: 0, reason: 'exit' }) });
    await f.pane('a', { shown: [role.id, finished.id], cwd: tree });
    await removeTree(tree);
    if (left === 'emptied') fs.mkdirSync(tree);
    assert.equal(await f.host.closeRoles.running(['a']), 1);
    f.host.disposeTerminal('a');
    await waitFor(async () => (await role.receipt()).settled && !alive(role.pid), 'the role ended');
    assert.deepEqual([(await role.receipt()).ended.reason, (await finished.receipt()).ended.reason], ['killed', 'exit']);
  });
}

test('off Windows, a helper that answers but does not end when asked is proved again, then ended with what it started in a group of its own', SLOW, async t => {
  const sent = [], pids = {};
  // Elsewhere the real signals and the real process list; Windows has neither, so there they are stood in for.
  const kill = (pid, signal) => { sent.push([pid, signal]); if (process.platform !== 'win32') process.kill(pid, signal); else if (signal === 'SIGKILL') process.kill(Math.abs(pid), signal); };
  const list = (_file, _args, _options, done) => done(null, [[process.pid, 1, process.pid], [pids.program, pids.helper, pids.program], [pids.helper, process.pid, process.pid]]
    .filter(([pid]) => alive(pid)).map(row => `${row.join(' ')} ${BORN}\n`).join(''));
  const f = app(t, { git: false, closing: { kill, ...(process.platform === 'win32' && { platform: 'linux', execFile: list }) } });
  const role = await f.helper({ stubborn: true });
  Object.assign(pids, { helper: role.pid, program: role.program });
  await f.pane('a', { shown: [role.id] });
  f.host.disposeTerminal('a');
  await waitFor(async () => (await role.receipt()).settled && !alive(role.pid) && !alive(role.program), 'the helper and its program gone', 20000);
  assert.deepEqual([sent[0], sent.slice(1).sort(), f.logs], [[role.pid, 'SIGTERM'], [[-role.program, 'SIGKILL'], [role.pid, 'SIGKILL']].sort(), []]);
  assert.deepEqual([(await role.receipt()).ended.reason, (await role.receipt()).exitCode], ['killed', 1]);
});

// A member outside Git whose processes exist only as rows [pid, parent, group, start], its helper 5000. As the real one does, the helper
// ends its CLI 5001 when it is asked to end, which leaves the CLI's command 5003 without its parent; `asked` says what else happens then.
async function closeFaked(t, { rows = [], asked = () => {}, killed = () => {}, stays, answers = true, list = answer => answer() }) {
  let table = [[0, 0, 0, BORN], [1, 0, 1, BORN], [900, 1, 900, BORN], [5000, 1, 5000, BORN], [5001, 5000, 5001, BORN], [5003, 5001, 5003, BORN], ...rows], lists = 0;
  const sent = [], id = randomUUID(), token = randomUUID(), has = pid => table.some(row => row[0] === pid);
  const world = { sent, has, add: (...row) => table.push(row), drop: (...pids) => {
    table = table.filter(([pid]) => !pids.includes(pid)).map(([pid, parent, ...rest]) => [pid, pids.includes(parent) ? 1 : parent, ...rest]);
  } };
  const kill = (target, signal) => {
    sent.push([target, signal]);
    if (signal === 'SIGTERM') { world.drop(5001); return asked(world); }
    world.drop(...table.filter(([pid, , group]) => target < 0 ? group === -target : pid === target).map(([pid]) => pid).filter(pid => pid !== stays));
    killed(world, target);
  };
  const execFile = (_file, args, _options, done) => args.includes('-A')
    ? list(() => done(null, table.map(row => `${row.join(' ')}\n`).join('')), done, ++lists) : done(new Error('no such process'), '');
  const server = net.createServer(socket => socket.end(has(5000) && (answers || !sent.length) ? token : ''));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const f = app(t, { git: false, closing: { platform: 'linux', kill, execFile }, extra: { AgentCalls: Object.assign(Object.create(AgentCalls), { alive: has }) } });
  f.lifetime.defer('close server', () => new Promise(resolve => server.close(resolve)));
  f.store().create({ id, argv: [], source: 'dispatch', cwd: f.repo, createdAt: Date.now(), helperPid: 5000, lease: { port: server.address().port, token } });
  await f.pane('a', { shown: [id] });
  f.host.disposeTerminal('a');
  const unidentified = () => f.logs.some(entry => /identified/.test(entry.reason));
  await waitFor(async () => (await f.store().readNow(id)).settled || unidentified(), 'the receipt');
  assert.equal((await f.store().readNow(id)).ended?.reason, unidentified() ? undefined : 'killed');
  assert.deepEqual(sent[0], [5000, 'SIGTERM']);
  assert.ok(sent.slice(1).every(([, signal]) => signal === 'SIGKILL'));
  return { ...world, logs: f.logs.map(entry => entry.reason), ended: sent.slice(1).map(([target]) => target).sort((a, b) => a - b) };
}

test('off Windows, what a member started ends with it though its parent went first, and nothing else does', SLOW, async t => {
  const { ended, logs } = await closeFaked(t, { rows: [[5004, 5003, 900, BORN], [6000, 1, 6000, BORN], [6001, 6000, 6000, BORN]], asked: world => world.add(5009, 5003, 5009, LATER) });
  assert.deepEqual([ended, logs], [[-5009, -5003, -5000, 5004], []], 'in a group led from outside only the process itself');
});

test('off Windows, a number another program has by now is left alone with all below it', SLOW, async t => {
  const { ended, logs } = await closeFaked(t, { asked: world => { world.drop(5003); world.add(5003, 1, 5003, LATER); world.add(5010, 5003, 5010, LATER); } });
  assert.deepEqual([ended, logs], [[-5000], []]);
  const helper = await closeFaked(t, { asked: world => { world.drop(5000); world.add(5000, 1, 5000, LATER); world.add(5011, 5000, 5000, LATER); }, answers: false });
  assert.deepEqual([helper.ended, helper.logs], [[-5003], ['Its helper could not be identified.']], 'the helper’s own number too');
});

test('off Windows, a helper that goes by itself when asked leaves nothing running either', SLOW, async t => {
  const { ended, logs } = await closeFaked(t, { asked: world => world.drop(5000) });
  assert.deepEqual([ended, logs], [[-5003], []]);
});

test('off Windows, what is started during the ending ends too, and one that never stops starting more is given up and logged', SLOW, async t => {
  // 5002 takes its time to go and starts a command each time another one is ended.
  const options = limit => {
    let next = 5100;
    return { rows: [[5002, 5000, 5002, BORN]], stays: 5002, asked: world => world.drop(5000),
      killed: (world, target) => { if (target !== -5002 && next < 5100 + limit) world.add(++next, 5002, next, LATER); } };
  };
  const some = await closeFaked(t, options(2)), endless = await closeFaked(t, options(Infinity));
  assert.deepEqual([some.ended, some.logs], [[-5102, -5101, -5003, -5002], []]);
  assert.ok(endless.sent.length < 20);
  assert.match(endless.logs.join(), /keeps starting more/);
});

test('off Windows, a process list that fails or never answers prevents no request, and the proved helper’s own group is ended without it', SLOW, async t => {
  const failing = await closeFaked(t, { list: (_answer, done) => done(new Error('ps failed'), '') });
  assert.deepEqual([failing.ended, failing.logs.length], [[-5000], 1]);
  assert.match(failing.logs[0], /did not list/);
  const late = await closeFaked(t, { list: (answer, _done, count) => { if (count > 1) answer(); }, asked: world => world.drop(5000, 5003) });
  assert.deepEqual([late.ended, late.logs], [[], []]);
});

test('off Windows, a team member’s processes are listed before it is asked to stop, and what it leaves behind is ended', SLOW, async t => {
  const events = [], pids = {}, program = 99999999;
  const list = (_file, args, _options, done) => {
    if (!args.includes('-A')) return done(new Error('no such process'), '');
    events.push('list');
    const up = alive(pids.helper);
    done(null, `${up ? `${pids.helper} 1 ${pids.helper} ${BORN}\n` : ''}${program} ${up ? pids.helper : 1} ${program} ${BORN}\n`);
  };
  const f = app(t, { closing: { platform: 'linux', execFile: list, kill: (...sent) => events.push(sent) } }), role = await f.role();
  pids.helper = role.helper;
  f.host.controlMemory.recordControl = () => events.push('asked');
  await f.pane('a', { listed: [role.id] });
  f.host.disposeTerminal('a');
  await gone(role);
  await waitFor(() => events.some(Array.isArray), 'its program ended');
  assert.deepEqual([events.slice(0, 2), events.filter(Array.isArray), (await role.receipt()).ended.stoppedBy, f.logs], [['list', 'asked'], [[-program, 'SIGKILL']], 'owner', []]);
});

test('a hung helper the system did not describe in time is asked about again and ended', SLOW, async t => {
  let asked = 0;
  // The first question is cut off by its limit with no answer, as on a busy computer; the next is the real one.
  const query = (file, args, options, done) => args.includes('-A') || asked++ ? execFile(file, args, options, done)
    : execFile(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { ...options, timeout: 50 }, done);
  const f = app(t, { closing: { stopMs: 300, execFile: query } }), hung = await f.helper({ hung: true });
  await f.pane('a', { listed: [hung.id] });
  f.host.disposeTerminal('a');
  await waitFor(async () => (await hung.receipt()).settled || f.logs.some(entry => /identified/.test(entry.reason)), 'ended or given up');
  assert.deepEqual([alive(hung.pid), (await hung.receipt()).ended?.reason, f.logs.map(entry => /identified/.test(entry.reason))], [false, 'killed', [false]]);
});

test('a pane whose lead failed to start or restart still counts and ends the roles only its lead’s list holds, across a second failure', async t => {
  const f = app(t), store = f.store(), ids = [randomUUID(), randomUUID()], open = randomUUID();
  for (const id of [...ids, open]) store.create({ id, argv: [], source: 'dispatch', cwd: f.repo, createdAt: Date.now(), fenced: true });
  await f.pane('b', { listed: [open] });
  for (const id of ids) {
    await f.pane('a', { listed: [id] });
    f.host.disposeTerminal('a', { preserveNative: true, preserveCalls: true });
  }
  assert.deepEqual([f.sessions.has('a'), await f.host.closeRoles.running(['a'])], [false, 2]);
  f.host.disposeTerminal('a');
  await waitFor(async () => (await Promise.all(ids.map(id => store.readNow(id)))).every(entry => entry.settled), 'both runs ended');
  assert.deepEqual([(await store.readNow(open)).settled, await f.host.closeRoles.running(['a'])], [undefined, 0]);
});

test('the count for the question answers in time with the roles it knows when they cannot be looked up', async t => {
  const f = app(t, { closing: { lookMs: 50 }, extra: { loadTeamLocator: () => ({ locateTeam: () => new Promise(() => {}) }) } });
  await f.pane('a', { listed: [randomUUID()], shown: [randomUUID()] });
  let count;
  void f.host.closeRoles.running(['a']).then(value => { count = value; });
  await waitFor(() => count !== undefined, 'the count', 3000);
  assert.equal(count, 2);
});

test('an SSH conversation’s stops reach the server before its connection closes; a silent server is not waited for past the limit, nor by a reopened pane', async t => {
  const requests = [], ids = [randomUUID(), randomUUID()];
  const remote = answer => ({ request(name, args) { requests.push([name, args.runId]); return answer(); } });
  const f = app(t, { kind: 'ssh', closing: { remoteMs: 300 } }), forgot = () => f.events.filter(event => event.startsWith('forget'));
  const answer = Promise.withResolvers();
  await f.pane('a', { shown: ids, remote: remote(() => answer.promise) });
  assert.equal(await f.host.closeRoles.running(['a']), 2);
  f.host.disposeTerminal('a');
  await waitFor(() => requests.length === 2, 'both stops sent');
  assert.deepEqual([requests, forgot()], [ids.map(id => ['dispatch-stop', id]), []]);
  answer.resolve({ status: 'queued' });
  await waitFor(() => forgot().length === 1, 'the connection closed');
  await f.pane('a', { shown: [ids[0]], remote: remote(() => new Promise(() => {})) });
  f.host.disposeTerminal('a');
  await waitFor(() => forgot().length === 2, 'closed without an answer');
  await f.pane('a', { shown: [ids[0]], remote: remote(() => new Promise(() => {})) });
  f.host.disposeTerminal('a');
  f.host.closeRoles.release('a');
  assert.equal(forgot().length, 3);
});

test('only an explicit close stops roles: a restart, a switch of model or CLI, a crashed lead and quitting stop none', async t => {
  const taken = [], f = app(t);
  f.host.closeRoles = { take: id => { taken.push(id); return null; }, keep() {}, release() {} };
  for (const options of [{ preserveCalls: true }, { preserveNative: true, preserveCalls: true }, { preserveSwitch: true }, { preserveNative: true }]) {
    await f.pane('a');
    f.host.disposeTerminal('a', options);
  }
  await f.pane('a');
  f.host.quitting = true;
  f.host.disposeTerminal('a');
  assert.deepEqual(taken, []);
  f.host.quitting = false;
  await f.pane('a');
  f.host.disposeTerminal('a');
  assert.deepEqual(taken, ['a']);
});

// What the app hears of a role of the app's own Claude broker, and what its receipt says, as `work` ends it.
async function brokered(t, { alive = false, work }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-app-closed-')), frames = [], events = [], brief = path.join(root, 'brief.md');
  resources(t).defer('remove folder', () => removeTree(root));
  const controlAddress = process.platform === 'win32' ? `\\\\.\\pipe\\agx-closed-${randomUUID()}` : path.join(root, 'c.sock');
  if (alive) {
    const server = net.createServer(socket => socket.destroy()).listen(controlAddress);
    await once(server, 'listening');
    t.after(() => server.close());
  }
  fs.writeFileSync(brief, 'Synthetic');
  const code = await dispatchWithClaudeRole({ work, onFrame: frame => frames.push(frame) }).run(['claude', '--role', 'review', '--title', 'Synthetic', '--model', 'sonnet',
    '--effort', 'high', '--permission', 'plan', '--cwd', root, '--brief', brief, '--out', path.join(root, 'answer.md')], {
    env: { ...dispatchEnvironment(), AGENTRIX_BOOTSTRAP: writeBootstrap(path.join(root, 'pane.json'), { controlAddress }) }, stdout: null, onEvent: event => events.push(event) });
  const told = frames.find(({ type }) => type === 'dispatch-end'), kept = events.find(({ type }) => type === 'dispatch.ended');
  assert.deepEqual([told.reason, told.detail, told.exitCode], [kept.reason, kept.detail, kept.exitCode], 'the app and the receipt hear the same');
  return [told.reason, told.detail, code];
}
const says = role => role.record({ type: 'assistant', message: { model: 'claude-sonnet-5-6', content: [{ type: 'text', text: 'Reading.' }] } });
const lose = () => { throw Object.assign(new Error('control_disconnected'), { uncertain: true }); };
const processGone = () => { throw Object.assign(new Error('run_failed: process_exited'), { code: 'run_failed', reason: 'process_exited' }); };

test('a member the closing app cut off says so, whichever went first, its channel or its process, and also before it had begun', SLOW, async t => {
  for (const gone of [lose, processGone]) {
    assert.deepEqual(await brokered(t, { work(role) { says(role); gone(); } }), ['restart-interrupted', '应用重启时中断', 1]);
    assert.deepEqual(await brokered(t, { work: gone }), ['restart-interrupted', '应用重启时中断', 1]);
  }
});

test('a member that failed by itself keeps its reason, and one that had handed back keeps its answer, as the app closes', SLOW, async t => {
  assert.deepEqual(await brokered(t, { alive: true, work(role) { says(role); processGone(); } }), ['error', 'process_exited', 1]);
  assert.deepEqual(await brokered(t, { alive: true, work(role) { says(role); lose(); } }), ['error', 'control_disconnected', 1]);
  assert.deepEqual(await brokered(t, { work(role) { says(role); role.push('error', { code: 'usage_limit' }); lose(); } }), ['error', 'usage_limit', 1]);
  assert.deepEqual(await brokered(t, { work(role) { says(role); finishRole(role, { answer: 'Done.' }); lose(); } }), ['exit', undefined, 0]);
});

test('the end of a role stopped with its conversation raises no alert and wakes no lead', async t => {
  const reached = [], f = app(t, { extra: { discardRoleEnds: id => reached.push(`discard ${id}`), forgetRoleNotices: id => reached.push(`forget ${id}`) } });
  const s = await f.pane('a', { shown: [randomUUID()] });
  const { onEvent } = createShellEvents({ ...f.host, acceptDispatchEvent: () => reached.push('event') });
  f.host.disposeTerminal('a');
  onEvent({ projectId: 'a', sessionKey: s.sessionKey, version: 1, type: 'dispatch-end' });
  assert.deepEqual([reached, f.events.includes('board a')], [['forget a', 'discard a'], true]);
});

test('the question names the roles that stop, is asked for them alone too, and is as before without any', async () => {
  const project = { id: 'a', name: 'x', terminals: [{ id: 'b' }] }, sessions = new Map(), asked = [], looked = [];
  let roles = 2;
  const { confirmTerminalClose } = createCloseGuards({ app: {}, sessions, findProject: () => project, getWindow: () => null, allowEditorClose: async () => true, setQuitting() {},
    t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]), openRoles: async ids => { looked.push(ids); return roles; },
    dialog: { showMessageBox: async (_window, { message, detail }) => { asked.push([message, detail]); return { response: 1 }; } } });
  const line = ROLE_TEXT.replace('{count}', '2'), ended = '所选终端内运行中的命令会被结束。项目文件会保留。', kept = '项目文件会保留，以后可以重新添加。';
  await confirmTerminalClose('b', '关闭');
  await confirmTerminalClose('a', '移除', true);
  sessions.set('b', { projectId: 'a', status: 'shell' });
  await confirmTerminalClose('b', '关闭');
  await confirmTerminalClose('b', '重启');
  assert.deepEqual(looked, [['b'], ['a', 'b'], ['b']], 'a restart keeps its roles and does not ask about them');
  roles = 0;
  await confirmTerminalClose('b', '关闭');
  sessions.clear();
  assert.equal(await confirmTerminalClose('b', '关闭'), true);
  assert.deepEqual(asked, [['关闭“x”的 1 个终端？', line], ['移除项目“x”？', `${kept}\n${line}`], ['关闭“x”的 1 个终端？', `${ended}\n${line}`],
    ['重启“x”的 1 个终端？', ended], ['关闭“x”的 1 个终端？', ended]]);
});
