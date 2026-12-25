// A Claude role in an SSH project, through the path the app uses: the lead's dispatch helper on the server asks this computer
// over the pane's channel (the worker's control socket, carried by the fake host as the worker carries it), main binds the request
// to the run the pane's dispatch record holds, and the role's session here runs the server's own `claude` (the offline stand-in)
// in the role's folder there.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createRemoteClaudeProcess } = require('../electron/features/ssh/codex-process.cjs');
const { createControlTunnels } = require('../electron/features/ssh/control-tunnel.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createSdkLoader } = require('../electron/features/claude-sdk/runtime.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration, resolveRemoteRegistration, scopeDigest } = require('../electron/features/agents/dispatch-registration.cjs');
const { writeSeatMap, MAX_SEAT_REPLICAS } = require('../electron/features/agents/call-seat.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { callRun } = require('../electron/app/room-runs.cjs');
const { createRoomLaunch } = require('../electron/app/room-launch.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { roleResultServer } = require('../integration/role-artifacts.cjs');
const dispatch = require('../integration/dispatch.cjs');
const { fixtureProcesses } = require('./fixtures/claude-sdk-processes.cjs');
const { claudeHost } = require('./helpers/ssh-fixture.cjs');
const { waitFor } = require('../scripts/wait.mjs');

let sdkModule;
try { sdkModule = require.resolve('@anthropic-ai/claude-agent-sdk'); } catch { }
const skip = !sdkModule && 'SDK dependency is not installed';
const integrationDir = path.resolve(__dirname, '..', 'integration');
const helper = path.join(integrationDir, 'dispatch.cjs');
const key = 'sk-ant-api03-desktop-key-that-stays-on-this-computer';
const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value).reverse(), decryptString: value => Buffer.from(value).reverse().toString() };
const flag = (args, name) => args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? (args.includes(name) ? args[args.indexOf(name) + 1] : null);

const MODEL = 'claude-opus-5-5';
// The variables a lead's process on the server holds and a role's never does (agent-projection ROLE_HIDDEN).
const LEAD_ONLY = ['AGENTRIX_BOOTSTRAP', 'AGENTRIX_REMOTE_ROLE_TOOLS', 'AGENTRIX_SEATS', 'AGENTRIX_SSH_HANDOFF_FILE', 'AGENTRIX_EVENT_TOKEN_FILE',
  'AGENTRIX_SOCKET', 'AGENTRIX_NOTIFY_FILE', 'AGENTRIX_READING_NOTE_FILE', 'AGENTRIX_ROOT', 'AGENTRIX_PYTHON',
  'AGENTRIX_ROOM_IMAGES_FILE', 'AGENTRIX_STANDALONE_TEAM_ROOT'];
// The pane's team as this computer saved it: the lead, a developer and a reviewer, each seat enabled when `members` names it.
const teamOf = members => ({ conductor: true,
  roles: [{ id: 'orchestrator', name: 'Orchestrator', kind: 'lead', enabled: true },
    { id: 'developer', name: 'Developer', kind: 'author', enabled: members.includes('developer'), definition: { access: 'scoped' } },
    { id: 'reviewer', name: 'Reviewer', kind: 'reviewer', enabled: members.includes('reviewer'), definition: { access: 'read' } }],
  effective: { orchestrator: { model: MODEL, effort: 'high' }, developer: { model: MODEL, effort: 'low' }, reviewer: { model: MODEL, effort: 'low' } } });

// A desktop with a saved API key, an SSH pane whose lead runs in conductor mode, and its server: the project folder, its home and
// Claude login, the lead's own variables, the live seats the lead's role tools read, and the worker's sockets for role helpers.
// `root`: the server user is root. `open`: the worker's answer to claude-open. `members`: the pane's enabled team seats.
// `seats`: the server's live seats, by default the team's.
async function sshRole(t, { root = false, open, members = ['developer', 'reviewer'], seats } = {}) {
  const scope = fixtureProcesses(t, 'agx-ssh-role-'), server = path.join(scope.directory, 'server');
  const folder = path.join(server, 'project'), home = path.join(server, 'home'), config = path.join(server, 'claude');
  for (const directory of [folder, home, config]) fs.mkdirSync(directory, { recursive: true });
  const bootstrap = path.join(server, 'dispatch.json');
  const serverEnv = { PATH: path.dirname(process.execPath), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, AGENTRIX_FAKE_OUTPUT: server,
    AGENTRIX_FAKE_API_SOURCE: 'none', AGENTRIX_FAKE_TOKEN_SOURCE: 'claude.ai', AGENTRIX_FAKE_ROOT: root ? '1' : '0', AGENTRIX_FAKE_NO_BWRAP: '1',
    ...Object.fromEntries(LEAD_ONLY.map(name => [name, path.join(server, name.toLowerCase())])), AGENTRIX_BOOTSTRAP: bootstrap, AGENTRIX_REMOTE_ROLE_TOOLS: '1',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }) };
  const host = claudeHost({ spawn: scope.spawn.bind(scope), folder, serverEnv, open, check: () => ({ version: '2.1.317', root }),
    info: { root: '/srv/project', cwd: '/srv/project', context: '' }, roleTools: { command: process.execPath, script: helper, path: serverEnv.PATH } });
  scope.defer(() => host.close());

  const project = { id: 'p', kind: 'ssh', path: folder, ssh: {} }, sessions = new Map(), waiters = new Set(), team = teamOf(members);
  const store = { projects: [project], findTerminal: id => id === 't' ? { project, record: {} } : null };
  const routing = { seatsInfo: () => team };
  const changed = () => { for (const waiter of [...waiters]) if (waiter.test()) { waiters.delete(waiter); waiter.resolve(); } };
  const intake = { AgentCalls, sessions, store, routing, scheduleState: changed, broadcast: changed, send() {}, report: error => { throw error; },
    os, claudeConfigDir: () => os.tmpdir(), sameDirectory: (a, b) => a === b };
  Object.assign(intake, createDispatchIntake(intake));
  const control = createDispatchControl({ resolveRun: registration => resolveRegistration({ sessions, store, routing, callsOf: intake.callsOf }, registration) });
  scope.defer(() => control.close());
  const tunnels = createControlTunnels({ accept: control.accept, createProcess: createRemoteClaudeProcess });
  const remote = new RemoteConnection({ id: 't', path: folder, ssh: {} }, { integrationDir, auth: { hasPending: () => false }, native: true, nativeAgent: 'claude',
    onEvent: (event, connection) => {
      const s = sessions.get(event.projectId);
      if (s && connection === s.remoteConnection && event.version === 1) intake.acceptDispatchEvent(s, project, event, ack => connection.ackDispatch(ack));
    },
    onControl: (message, connection) => tunnels.receive(message, connection) }, host.connect);
  scope.defer(() => remote.close());
  await remote.ready;
  remote.appliedRouting = team;
  const s = { terminalId: 't', projectId: 'p', sessionKey: 'k', agent: 'claude', nativeStructured: true, remoteConnection: remote };
  sessions.set('t', s);
  scope.defer(() => s.calls?.dispose());

  const factory = createClaudeRuntime({ directory: path.join(scope.directory, 'desktop'), safeStorage, loadSdk: createSdkLoader(),
    resolveExecutable: () => assert.fail('a local Claude Code lookup'), inspectCli: () => assert.fail('a local Claude Code check'),
    // As the app's provider does (native-session/host.cjs): a role's session runs on the channel its request came over.
    launchRemote: (spec, options) => spec.channel ? spec.channel.open(spec, options) : assert.fail('a new channel for a role') });
  scope.defer(() => factory.close());
  factory.credentials.save(key);
  registerClaudeWorker({ control, claude: factory, roleResultServer: (runId, resultFolder) => roleResultServer(helper, runId, resultFolder) });

  fs.writeFileSync(bootstrap, JSON.stringify(await host.serve({ projectId: 't', sessionKey: 'k' })));
  fs.writeFileSync(bootstrap + '.seats', writeSeatMap(seats ?? Object.fromEntries(['developer', 'reviewer'].map(id => [id, team.effective[id]]))));
  const until = (test, label) => scope.wait(new Promise(resolve => {
    if (test()) resolve(); else waiters.add({ test, resolve });
  }), label, 15000);
  // The lead's role tools start the helper on the server for a seat: this one in the test's process, on the lead's environment.
  const start = ({ turn, files, seat = 'developer', role = 'exec', permission = 'acceptEdits', allow = ['allowed.txt'] }) => {
    const brief = path.join(server, `${turn}-${randomUUID()}.md`), events = [];
    fs.writeFileSync(brief, `Make only the permitted edit. AGENTRIX_FAKE_TURN=${turn}${files ? ` AGENTRIX_FAKE_FILES=${files.join('|')}` : ''}`);
    const env = { ...process.env, HOME: home, USERPROFILE: home, GIT_CEILING_DIRECTORIES: server, AGENTRIX_BOOTSTRAP: bootstrap,
      AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_DISPATCH_DEPTH: '0' };
    const seen = event => { events.push(event); changed(); };
    const status = dispatch.run(['claude', '--seat', seat, '--role', role, '--title', 'SSH role', '--cwd', folder, '--brief', brief,
      '--out', `${brief}.out`, '--permission', permission, ...allow.flatMap(glob => ['--allow', glob])], { env, stdout: null, onEvent: seen });
    return { status, events, ended: () => events.find(event => event.type === 'dispatch.ended'),
      told: () => events.filter(event => ['dispatch.ended', 'dispatch.start-failed'].includes(event.type)).map(event => JSON.stringify(event)).join('\n') };
  };
  const records = () => [...(s.calls?.calls.values() ?? [])];
  const record = () => records()[0];
  const opened = () => host.requests.filter(message => message.op === 'claude-open');
  // The server's claude for this role runs: the helper confirmed the role's start from its session.
  const running = async (run, count = 1) => {
    await until(() => run.events.some(event => event.type === 'dispatch.started') && host.children.size === count, 'the role’s start');
    return [...host.children.values()].at(-1);
  };
  const exited = child => scope.wait(child.exitCode !== null || child.signalCode !== null ? Promise.resolve()
    : new Promise(resolve => child.once('close', resolve)), 'the server’s claude to end', 15000);
  return { scope, host, folder, server, remote, control, start, record, records, opened, until, running, exited };
}
const detail = run => JSON.stringify(run.events.filter(event => event.type !== 'dispatch.running'));

test('a writable Claude role in an SSH project runs the server’s claude in its folder, edits only its files and hands back to the lead', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t), run = f.start({ turn: 'ROLE_EDITS' });
  assert.equal(await run.status, 0, detail(run));
  const end = run.ended();
  assert.equal(end.reason, 'exit');
  assert.equal(end.result.source, 'finish-role', JSON.stringify(end.result));
  assert.equal(end.refused.first.reason, 'outside_scope', JSON.stringify(end.refused));
  assert.equal(fs.readFileSync(path.join(f.folder, 'allowed.txt'), 'utf8'), 'role edit');
  assert.equal(fs.existsSync(path.join(f.folder, 'outside.txt')), false, 'the edit outside the role’s files was refused before it ran');
  const [open] = f.opened();
  assert.equal(open.cwd, f.folder, 'the role’s own folder on the server');
  assert.equal(flag(open.args, '--permission-mode'), 'bypassPermissions');
  assert.ok(Object.keys(open.env).every(name => /^CLAUDE_(?:CODE|AGENT_SDK)_/.test(name)) && !JSON.stringify(open).includes(key), 'no key or variable of this computer');
  const servers = JSON.parse(flag(open.args, '--mcp-config')).mcpServers;
  assert.deepEqual([servers.agentrix_role.command, ...servers.agentrix_role.args.slice(0, 2)], [process.execPath, helper, 'mcp-role'],
    'the role’s result server is the server’s Node and helper');
  // The lead's pane holds the run's start and its end.
  await f.until(() => f.record()?.done === true, 'the pane’s record of the end');
  assert.equal(f.record().key, end.id);
  assert.equal(f.record().seat, 'developer');
});

test('an SSH Claude role’s edit through a link or .. out of its folder is refused from where the path leads on the server', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t), elsewhere = path.join(f.server, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(f.folder, 'link'), 'junction');
  const run = f.start({ turn: 'ROLE_EDITS', files: ['allowed.txt', 'link/escape.txt', '../escape.txt'], allow: ['allowed.txt', 'link/**'] });
  assert.equal(await run.status, 0, detail(run));
  assert.equal(run.ended().refused.count, 2, JSON.stringify(run.ended().refused));
  assert.equal(run.ended().refused.first.reason, 'outside_worktree', 'the link leads out of the role’s folder');
  assert.equal(fs.readFileSync(path.join(f.folder, 'allowed.txt'), 'utf8'), 'role edit');
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'the link’s target outside the folder was not written');
  assert.equal(fs.existsSync(path.join(f.server, 'escape.txt')), false);
  assert.ok(f.host.requests.some(message => message.op === 'real-paths' && message.paths.some(file => file.endsWith(path.join('link', 'escape.txt')))),
    'the server said where the link leads');
});

test('a read-only Claude role in an SSH project is refused every edit before it runs, from the pane’s record of the role', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t), run = f.start({ turn: 'ROLE_EDITS', role: 'review', permission: 'dontAsk' });
  assert.equal(await run.status, 0, detail(run));
  assert.equal(run.ended().refused.first.reason, 'read_only');
  assert.deepEqual(['allowed.txt', 'outside.txt'].filter(file => fs.existsSync(path.join(f.folder, file))), []);
  assert.equal(flag(f.opened()[0].args, '--permission-mode'), 'dontAsk');
  assert.equal(f.record().readOnly, true);
});

test('a reviewer seat of the pane’s team runs read-only over SSH even when its run was declared writable', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t), run = f.start({ turn: 'ROLE_EDITS', seat: 'reviewer' });
  assert.equal(await run.status, 0, detail(run));
  assert.equal(f.record().readOnly, false, 'declared writable');
  assert.equal(run.ended().refused.first.reason, 'read_only');
  assert.deepEqual(['allowed.txt', 'outside.txt'].filter(file => fs.existsSync(path.join(f.folder, file))), []);
  assert.equal(flag(f.opened()[0].args, '--permission-mode'), 'dontAsk');
});

test('a declared SSH run whose seat or model is not the pane’s own team starts no Claude Code', { skip, timeout: 60000 }, async t => {
  for (const [name, seats, seat] of [
    ['a seat the pane does not have', { developer: { model: MODEL, effort: 'low' }, outsider: { model: MODEL, effort: 'low' } }, 'outsider'],
    ['another model for the seat', { developer: { model: 'claude-sonnet-5-5', effort: 'low' } }, 'developer']]) {
    await t.test(name, async t => {
      const f = await sshRole(t, { seats }), run = f.start({ turn: 'ROLE_EDITS', seat });
      assert.notEqual(await run.status, 0);
      assert.match(run.told(), /dispatch\.off_team/);
      assert.deepEqual(f.opened(), []);
    });
  }
});

test('an SSH pane with one enabled worker accepts four Claude runs and refuses a fifth', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t, { members: ['developer'] }), runs = [], children = [];
  for (const seat of ['developer', 'developer#2', 'developer#3', 'developer#4']) {
    const run = f.start({ turn: 'HOLD', seat, allow: [seat + '.txt'] });
    runs.push(run);
    children.push(await f.running(run, runs.length));
  }
  const fifth = f.start({ turn: 'ROLE_EDITS' });
  assert.notEqual(await fifth.status, 0);
  assert.match(fifth.told(), /dispatch\.role_limit/);
  assert.equal(f.opened().length, 4);
  process.emit('SIGTERM');
  for (const run of runs) assert.notEqual(await run.status, 0);
  await Promise.all(children.map(f.exited));
});

test('an SSH Claude role’s process holds none of the lead’s variables, and its own dispatch is refused as a local role’s is', { skip, timeout: 90000 }, async t => {
  const f = await sshRole(t), run = f.start({ turn: 'ROLE_DISPATCH' });
  assert.equal(await run.status, 0, detail(run));
  const seen = JSON.parse(fs.readFileSync(path.join(f.server, 'role-dispatch.json'), 'utf8'));
  assert.deepEqual(seen.env.filter(name => LEAD_ONLY.includes(name.toUpperCase())), []);
  assert.notEqual(seen.status, 0);
  assert.match(seen.output, /Agentrix control is unavailable \(bootstrap\/missing_environment\)/);
  assert.equal(f.opened().length, 1, 'the role started no Claude Code of its own');
  assert.equal(f.records().length, 1);
});

test('stopping an SSH Claude role ends the server’s claude and the run says it was stopped, in the helper and the pane', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t), run = f.start({ turn: 'HOLD' });
  const child = await f.running(run);
  // The lead's stop_role on the server signals the helper.
  process.emit('SIGTERM');
  assert.notEqual(await run.status, 0);
  await f.exited(child);
  assert.ok(f.host.requests.some(message => message.op === 'claude-close' && message.processId === f.opened()[0].processId), 'closed on the server');
  assert.equal(run.ended().reason, 'killed', JSON.stringify(run.ended()));
  await f.until(() => f.record()?.done === true, 'the pane’s record of the end');
});

test('a lost SSH connection or this computer’s quit ends the role’s claude on the server and its run, never leaving one behind', { skip, timeout: 90000 }, async t => {
  for (const end of ['connection', 'quit']) {
    await t.test(end, async t => {
      const f = await sshRole(t), run = f.start({ turn: 'HOLD' });
      const child = await f.running(run);
      if (end === 'connection') f.remote.close();
      else f.control.close();
      assert.notEqual(await run.status, 0);
      await f.exited(child);
      if (end === 'quit') assert.ok(f.host.requests.some(message => message.op === 'claude-close'), 'closed on the server');
      assert.equal(run.ended().reason, 'error', JSON.stringify(run.ended()));
    });
  }
});

test('the SSH server keeps its concurrency ceilings for simultaneous Claude processes and control connections and reports exhaustion', { skip, timeout: 60000 }, async t => {
  const source = fs.readFileSync(path.join(integrationDir, 'remote-worker.py'), 'utf8');
  assert.equal(Number(/^CLAUDE_PROCESS_LIMIT = (\d+)$/m.exec(source)[1]), 62);
  assert.equal(Number(/^CONTROL_CONNECTION_LIMIT = (\d+)$/m.exec(source)[1]), 64);
  assert.equal(MAX_SEAT_REPLICAS, 4);
  const full = new Error('远程 Claude Code 进程数量已达上限。');
  const f = await sshRole(t, { open: () => full }), run = f.start({ turn: 'ROLE_EDITS' });
  assert.notEqual(await run.status, 0);
  assert.match(run.told(), /远程 Claude Code 进程数量已达上限/);
});

test('an SSH helper’s request for a run the pane never declared, or without the worker’s capability, starts nothing', { skip, timeout: 30000 }, async t => {
  const f = await sshRole(t), { connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
  const bootstrap = JSON.parse(fs.readFileSync(path.join(f.server, 'dispatch.json'), 'utf8'));
  const refused = await connectDispatchControl({ address: bootstrap.controlAddress, runId: '0f0e0d0c-0b0a-4908-8706-050403020100', projectId: 't',
    sessionKey: 'k', capability: bootstrap.controlCapability, cwd: f.folder, agent: 'claude', allow: ['allowed.txt'], readOnly: false, timeout: 10000 })
    .then(() => null, error => error);
  assert.equal(refused?.category, 'dispatch.unknown_run');
  const forged = await connectDispatchControl({ address: bootstrap.controlAddress, runId: '0f0e0d0c-0b0a-4908-8706-050403020101', projectId: 't',
    sessionKey: 'k', capability: 'not-the-worker’s', cwd: f.folder, agent: 'claude', allow: [], readOnly: false, timeout: 3000 })
    .then(() => null, error => error);
  assert.ok(forged, 'a connection without the worker’s capability is never carried');
  assert.deepEqual(f.opened(), []);
});

// The pane, its channel and a declared run of its developer seat, for main's resolver.
function declaredRun(overrides = {}) {
  const project = { id: 'p', kind: 'ssh', path: '/srv/project' }, connection = { appliedRouting: teamOf(['developer', 'reviewer']) }, channel = {};
  const allow = ['allowed.txt'], session = { agent: 'claude', nativeStructured: true, remoteConnection: connection };
  const call = { dispatch: true, done: false, sourceAgent: 'claude', cwd: '/srv/project', role: '执行', readOnly: false, allowDigest: scopeDigest(allow),
    seat: 'developer', seatSource: 'declared', requested: { model: MODEL, effort: 'low', fast: false }, ...overrides };
  const deps = { sessions: new Map([['t', session]]), store: { findTerminal: () => ({ project }) }, routing: { seatsInfo: () => connection.appliedRouting },
    callsOf: () => ({ byId: id => id === 'dispatch:run' ? call : null }) };
  const registration = { runId: 'run', projectId: 't', agent: 'claude', cwd: '/srv/project', allow, readOnly: true, via: { connection, channel } };
  return { deps, registration, connection, channel, call, resolve: (more = {}) => resolveRegistration(deps, { ...registration, ...more }) };
}

test('main starts an SSH Claude role only for an unfinished run its pane declared over that pane’s channel, for a seat of the pane’s team', async () => {
  const d = declaredRun(), bound = await d.resolve();
  assert.equal(bound.run.remote, d.channel);
  assert.deepEqual(bound.limit, { pane: d.connection, size: 8 });
  assert.equal(bound.run.readOnly, false, 'a developer seat declared writable');
  assert.equal((await d.resolve({ via: { connection: {}, channel: d.channel } })).refused, 'dispatch.session_mismatch');
  assert.equal((await d.resolve({ allow: ['other.txt'] })).refused, 'dispatch.control_unbound');
  assert.equal((await d.resolve({ cwd: '/srv' })).refused, 'dispatch.control_unbound');
  assert.equal((await declaredRun({ done: true }).resolve()).refused, 'dispatch.unknown_run', 'a finished run');
  assert.equal((await declaredRun({ sourceAgent: 'codex' }).resolve()).refused, 'dispatch.control_unbound', 'another CLI');
  assert.equal((await declaredRun({ seat: 'outsider' }).resolve()).refused, 'dispatch.off_team');
  const legacy = declaredRun({ offTeam: true });
  assert.equal((await legacy.resolve()).run?.seat, 'developer', 'the confirmed team supersedes the old off-team flag');
  legacy.connection.appliedRouting = teamOf(['reviewer']);
  assert.equal((await legacy.resolve()).refused, 'dispatch.off_team', 'the confirmed team disabled the developer');
  assert.equal((await declaredRun({ requested: { model: 'claude-sonnet-5-5' } }).resolve()).refused, 'dispatch.off_team');
  const reviewer = await declaredRun({ seat: 'reviewer' }).resolve();
  assert.equal(reviewer.run.readOnly, true, 'a reviewer seat stays read-only');
  assert.deepEqual(reviewer.run.allow, []);
  d.connection.appliedRouting = { ...d.connection.appliedRouting, conductor: false };
  assert.equal((await d.resolve()).refused, 'dispatch.conductor_off');
});

test('a declaration that comes after main’s wait for it binds nothing; one within the wait binds', async () => {
  for (const [arrives, refused] of [[1000, undefined], [2000, 'dispatch.unknown_run']]) {
    const d = declaredRun(), call = d.call;
    let clock = 0;
    const deps = { ...d.deps, now: () => clock, wait: async ms => { clock += ms; }, callsOf: () => ({ byId: id => id === 'dispatch:run' && clock >= arrives ? call : null }) };
    const result = await resolveRemoteRegistration(deps, d.registration);
    assert.equal(result.refused, refused, `a declaration at ${arrives} ms`);
  }
});

test('malformed worker control data closes only the affected helper stream', () => {
  const streams = [], sent = [], connection = { events: new (require('node:events').EventEmitter)(), send: message => sent.push(message) };
  const tunnels = createControlTunnels({ accept: stream => streams.push(stream) });
  const roleTools = { command: '/bin/node', script: '/dispatch.cjs', path: '/bin' };
  for (const id of [1, 2]) tunnels.receive({ type: 'control-open', connection: id, register: { type: 'register' }, roleTools }, connection);
  tunnels.receive({ type: 'control-data', connection: 1, data: 'Y!Q==' }, connection);
  tunnels.receive({ type: 'control-data', connection: 2, data: 'YQ==' }, connection);
  assert.deepEqual(sent, [{ op: 'control-close', connection: 1 }]);
  assert.deepEqual([streams[0].destroyed, streams[1].read().toString()], [true, 'a']);
  connection.events.emit('exit');
});

test('an SSH run is bound once: after its helper’s connection closes, a second registration for it is refused', async () => {
  const pane = {}, resolved = [];
  const control = createDispatchControl({ resolveRun: async registration => {
    resolved.push(registration.runId);
    return { run: { runId: registration.runId, projectId: 't', agent: 'claude', cwd: '/srv/project', allow: [], readOnly: true, local: false, leadMode: 'claude' },
      limit: { pane, size: 4 } };
  } });
  const tunnels = createControlTunnels({ accept: control.accept, createProcess: createRemoteClaudeProcess });
  const replies = new Map(), events = new (require('node:events').EventEmitter)();
  const connection = { events, closed: false, send(message) {
    if (message.op !== 'control-data') return;
    for (const line of Buffer.from(message.data, 'base64').toString('utf8').split('\n').filter(Boolean)) {
      replies.get(message.connection)?.resolve(JSON.parse(line));
    }
  } };
  const register = id => {
    const reply = Promise.withResolvers();
    replies.set(id, reply);
    tunnels.receive({ type: 'control-open', connection: id, register: { v: 1, type: 'register', runId: '0f0e0d0c-0b0a-4908-8706-050403020102', projectId: 't',
      agent: 'claude', cwd: '/srv/project', allow: [], readOnly: true }, roleTools: { command: '/usr/bin/node', script: '/srv/dispatch.cjs', path: '/usr/bin' } }, connection);
    return reply.promise;
  };
  assert.equal((await register(1)).type, 'registered');
  tunnels.receive({ type: 'control-close', connection: 1 }, connection);
  const again = await register(2);
  assert.deepEqual([again.type, again.code], ['refused', 'dispatch.duplicate_run']);
  assert.equal(resolved.length, 1, 'the second was refused before main looked it up');
  control.close();
});

// The pane's Claude lead in the SSH view, opened as the app opens it (native-session/host.cjs launchRemote, on the provider's
// spawn seam) on a fake host that answers as the worker does, with the role control, the dispatch intake and the role worker
// main runs. The pane's record is made after the start and the router then binds it (runtime.bindHost), as for a resumed
// conversation or a restarted pane, whose record is a new one. `conductor`: the pane's mode when the lead opens.
async function sshLead(t, { conductor = true, server: serverExtra = {}, git = false } = {}) {
  const { launchRemote } = require('../electron/features/native-session/host.cjs');
  const { startupNote } = require('../electron/features/agents/handoff.cjs');
  const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
  const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
  const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
  const scope = fixtureProcesses(t, 'agx-ssh-lead-'), server = path.join(scope.directory, 'server');
  const folder = path.join(server, 'project'), home = path.join(server, 'home'), config = path.join(server, 'claude');
  for (const directory of [folder, home, config]) fs.mkdirSync(directory, { recursive: true });
  // Team commands read the repository with git: only git's own folder joins the server's PATH.
  const gitFolder = git && path.dirname(require('node:child_process').execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]);
  if (git) require('node:child_process').execFileSync('git', ['init', '-q'], { cwd: folder });
  const bootstrap = path.join(server, 'dispatch.json');
  const serverEnv = { PATH: [path.dirname(process.execPath), ...gitFolder ? [gitFolder] : []].join(path.delimiter), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, AGENTRIX_FAKE_OUTPUT: server,
    AGENTRIX_FAKE_API_SOURCE: 'none', AGENTRIX_FAKE_TOKEN_SOURCE: 'claude.ai', AGENTRIX_FAKE_ROOT: '0', AGENTRIX_FAKE_NO_BWRAP: '1', GIT_CEILING_DIRECTORIES: server,
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }), ...serverExtra };
  const host = claudeHost({ spawn: scope.spawn.bind(scope), folder, serverEnv, bootstrap, check: () => ({ version: '2.1.317', root: false }),
    info: { root: '/srv/project', cwd: '/srv/project', context: '' }, roleTools: { command: process.execPath, script: helper, path: serverEnv.PATH } });
  scope.defer(() => host.close());
  fs.writeFileSync(bootstrap, JSON.stringify(await host.serve({ projectId: 't', sessionKey: 'k' })));

  const project = { id: 'p', kind: 'ssh', path: folder, ssh: { host: 'fixture' } }, sessions = new Map(), waiters = new Set();
  const team = { ...teamOf(['developer', 'reviewer']), conductor }, seats = { developer: team.effective.developer, reviewer: team.effective.reviewer };
  const store = { projects: [project], findTerminal: id => id === 't' ? { project, record: {} } : null };
  const routing = { seatsInfo: () => team, dispatchSeats: () => seats, launch: () => ({ guide: null, agentSeats: seats }),
    sessionSnapshot: () => null, leadOptions: () => null };
  const changed = () => { for (const waiter of [...waiters]) if (waiter.test()) { waiters.delete(waiter); waiter.resolve(); } };
  const roleEnds = [], roomLines = new Map();
  // The room's line for each run, by the room's own rule (app/room-runs.cjs callRun), as main's room host draws it for the session it is told of.
  const roomHost = { isOwnerRun: () => false, observe: (_project, session, call) => {
    if (session === sessions.get('t')) roomLines.set(call.key, callRun({ segmentId: 'segment', roles: [] }, call).state);
    changed();
  } };
  const intake = { AgentCalls, sessions, store, routing, scheduleState: changed, broadcast: changed, send() {}, report: error => { throw error; },
    os, claudeConfigDir: () => os.tmpdir(), sameDirectory: (a, b) => a === b, roomHost,
    roleEnded: (_s, _project, event, release) => { roleEnds.push(event); release?.(true); changed(); } };
  Object.assign(intake, createDispatchIntake(intake));
  const control = createDispatchControl({ resolveRun: registration => resolveRegistration({ sessions, store, routing, callsOf: intake.callsOf }, registration) });
  scope.defer(() => control.close());
  class Connection extends RemoteConnection { constructor(remoteProject, options) { super(remoteProject, options, host.connect); } }
  const deps = { findProject: () => project, routing, sessions, integrationDir, path, READING_NOTE: 'Note.', startupNote, sshAuth: { hasPending: () => false },
    prepareAskpass: () => undefined, RemoteConnection: Connection, createRemoteClaudeProcess,
    // main's own: a pane's dispatch events count only from the channel that is the pane's (terminal-events/shell-events.cjs).
    onEvent: (event, connection) => {
      const s = sessions.get(event.projectId);
      if (s && connection === s.remoteConnection && event.version === 1) intake.acceptDispatchEvent(s, project, event, ack => connection.ackDispatch(ack));
    } };
  deps.controlTunnels = createControlTunnels({ accept: control.accept, createProcess: createRemoteClaudeProcess });
  const factory = createClaudeRuntime({ directory: path.join(scope.directory, 'desktop'), safeStorage, loadSdk: createSdkLoader(),
    resolveExecutable: () => assert.fail('a local Claude Code lookup'), inspectCli: () => assert.fail('a local Claude Code check'),
    launchRemote: (spec, options) => spec.channel ? spec.channel.open(spec, options) : launchRemote(deps, spec, { ...options, spawner: true }) });
  scope.defer(() => factory.close());
  factory.credentials.save(key);
  registerClaudeWorker({ control, claude: factory, roleResultServer: (runId, resultFolder) => roleResultServer(helper, runId, resultFolder) });

  const events = [], told = [];
  const emit = event => { events.push(event); changed(); };
  const spec = { kind: 'ssh', agent: 'claude', owner: 'gui', projectId: 'p', terminalId: 't', runtimeSessionId: randomUUID(), sessionKey: 'k', cwd: folder,
    env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } };
  sessions.set('t', { terminalId: 't', projectId: 'p', nativeStructured: true, nativeRuntimeSessionId: 'the pane’s previous run', cliActive: true });
  const runtime = factory.create(spec, emit);
  scope.defer(() => runtime.close());
  await runtime.start();
  const s = { terminalId: 't', projectId: 'p', sessionKey: 'k', agent: 'claude', nativeStructured: true, nativeRuntimeSessionId: spec.runtimeSessionId, cliActive: true, status: 'codex' };
  sessions.set('t', s);
  scope.defer(() => s.calls?.dispose());
  runtime.bindHost?.();
  const until = (test, label) => scope.wait(new Promise(resolve => {
    if (test()) resolve(); else waiters.add({ test, resolve });
  }), label, 30000);
  const turn = async text => {
    const done = events.filter(event => event.type === 'turn.completed').length;
    await runtime.send({ clientMessageId: randomUUID(), text: `AGENTRIX_FAKE_TURN=${text}` });
    await until(() => events.filter(event => event.type === 'turn.completed').length > done, `the lead’s ${text} turn`);
  };
  const presentation = createSessionPresentation({ sessions, store, routing, report: error => { throw error; }, refreshRemoteRouting, adapterOf, t: text => text,
    nativeSessions: { applyRouting: async () => {}, switchState: () => null }, send() {}, tellRemoteRouting: (_s, _project, modeChanged) => told.push(modeChanged) });
  const leadRole = () => {
    const file = path.join(server, 'lead-role.json'), result = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file);
    return result;
  };
  return { scope, host, folder, server, team, s, turn, until, told, leadRole, roleEnds, roomLines, intake, save: () => presentation.refreshRoutingNotes(new Set(), 'p'),
    opens: () => host.requests.filter(message => message.op === 'open'), claudeOpens: () => host.requests.filter(message => message.op === 'claude-open'),
    records: () => [...(s.calls?.calls.values() ?? [])] };
}

test('a Claude lead in the SSH view opened in conductor mode has its role tools from the start, and its own start_role runs a Claude role there', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t);
  const [open] = f.opens();
  assert.equal(open.claudeLead?.conductor, true, 'the channel opens with the pane’s mode');
  assert.deepEqual(Object.keys(open.claudeLead.seatsMap).sort(), ['developer', 'reviewer']);
  assert.equal(f.s.remoteConnection?.connected, true, 'the pane’s record holds the lead’s channel');
  await f.turn('LEAD_ROLE');
  const [lead] = f.claudeOpens();
  const servers = JSON.parse(flag(lead.args, '--mcp-config')).mcpServers;
  assert.deepEqual([servers.agentrix?.command, ...servers.agentrix.args], [process.execPath, helper, 'mcp', 'claude'], 'the lead’s role tools are the server’s helper');
  const started = f.leadRole();
  assert.notEqual(started.isError, true, JSON.stringify(started));
  assert.ok(started.listed.includes('start_role'));
  await f.until(() => f.records()[0]?.done === true, 'the role’s end in the pane');
  assert.equal(fs.readFileSync(path.join(f.folder, 'allowed.txt'), 'utf8'), 'role edit');
  assert.equal(f.claudeOpens().length, 2, 'the lead and its role');
  assert.equal(f.records()[0].seat, 'developer');
});

test('turning conductor mode off with the SSH lead open reaches the server and the lead is told; its start_role then refuses', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t);
  f.team.conductor = false;
  await f.save();
  const update = f.host.requests.filter(message => message.op === 'claude-lead');
  assert.deepEqual(update.map(message => message.claudeLead.conductor), [false], 'the save reaches the server');
  assert.deepEqual(f.told, [true], 'the lead is told its mode changed');
  await f.turn('LEAD_ROLE');
  const refused = f.leadRole();
  assert.ok(refused.listed.includes('start_role'), 'its tools stay listed, as a local lead’s');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Conductor mode is off/);
  assert.equal(f.claudeOpens().length, 1, 'no role started');
});

test('an SSH lead opened in native mode lists its role tools; turning conductor mode on reaches the server, the lead is told and its start_role runs a role', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t, { conductor: false });
  assert.equal(f.opens()[0].claudeLead?.conductor, false);
  f.team.conductor = true;
  await f.save();
  assert.deepEqual(f.host.requests.filter(message => message.op === 'claude-lead').map(message => message.claudeLead.conductor), [true]);
  assert.deepEqual(f.told, [true]);
  await f.turn('LEAD_ROLE');
  const started = f.leadRole();
  assert.notEqual(started.isError, true, JSON.stringify(started));
  assert.ok(started.listed.includes('start_role'));
  await f.until(() => f.records()[0]?.done === true, 'the role’s end in the pane');
  assert.equal(fs.readFileSync(path.join(f.folder, 'allowed.txt'), 'utf8'), 'role edit');
});

test('a Claude role that cannot start on the server leaves its pane a card with the reason, and the lead reads it with role_result', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t, { server: { AGENTRIX_FAKE_ROLE_START_FAIL: '1' } });
  await f.turn('LEAD_ROLE');
  const started = f.leadRole(), reason = /the fixture role refuses to start/;
  assert.equal(started.isError, true);
  assert.match(started.content[0].text, reason, 'start_role says why');
  await f.until(() => f.records()[0]?.done === true, 'the role’s end in the pane');
  const [card] = f.s.calls.snapshot().flatMap(group => group.items);
  assert.match(card.failure?.detail ?? '', reason, 'the card in 调用的模型 says why');
  // The lead's role tools hold no run for it (start_role failed, or they started again since): its record on the server answers.
  fs.writeFileSync(path.join(f.server, 'lead-role-id.txt'), /failed to start (\S+):/.exec(started.content[0].text)[1]);
  await f.turn('LEAD_RESULT');
  const result = f.leadRole();
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.match(result.content[0].text, reason);
});

test('a role still running when its pane’s SSH channel goes away is recorded ended in the pane, and the lead is told once', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t, { server: { AGENTRIX_FAKE_ROLE_TURN: 'ROLE_HOLD' } });
  const held = path.join(f.server, 'role-hold.pid'), watcher = fs.watch(fs.realpathSync.native(f.server));
  // Watched by its real path: libuv on Windows aborts when a watched folder's 8.3 short name differs from the long name it reads
  // back, and when a watched folder is removed under it, so the watcher closes before the fixture removes the folder.
  f.scope.defer(async () => watcher.close());
  const holding = f.scope.wait(new Promise(resolve => {
    watcher.on('change', () => { if (fs.existsSync(held)) resolve(); });
  }), 'the role’s own command', 30000);
  await f.turn('LEAD_ROLE');
  assert.notEqual(f.leadRole().isError, true);
  await holding;
  assert.equal(f.records()[0].done, false);
  f.s.remoteConnection.close();
  await f.until(() => f.records()[0]?.done === true && f.roleEnds.length === 1, 'the run’s end in the pane');
  assert.deepEqual([f.roleEnds[0].reason, f.roleEnds[0].stoppedBy, f.records()[0].failure?.detail], ['killed', 'connection', 'SSH 连接已断开，角色已在远端结束。']);
  assert.match(require('../electron/features/agents/lead-runs.cjs').roleEndText(f.roleEnds[0], null), /Outcome: stopped because the SSH connection went away\./, 'the lead is told why');
  const [card] = f.s.calls.snapshot().flatMap(group => group.items);
  assert.notEqual(card.state, 'running');
  assert.deepEqual([card.failure.stoppedBy, f.roomLines.get(f.records()[0].key)], ['connection', 'stopped'], 'the card and the room line say the same end');
});

test('the owner’s stop for a running role of an SSH project ends it on the server, records it stopped and tells the lead', { skip, timeout: 120000 }, async t => {
  const { createInterventions } = require('../electron/features/agents/interventions.cjs');
  // The server's project is a git repository, as a team's is: a role's inbox is in its team folder.
  const f = await sshLead(t, { server: { AGENTRIX_FAKE_ROLE_TURN: 'ROLE_HOLD' }, git: true });
  const held = path.join(f.server, 'role-hold.pid'), watcher = fs.watch(fs.realpathSync.native(f.server));
  f.scope.defer(async () => watcher.close());
  const holding = f.scope.wait(new Promise(resolve => {
    watcher.on('change', () => { if (fs.existsSync(held)) resolve(); });
  }), 'the role’s own command', 30000);
  await f.turn('LEAD_ROLE');
  await holding;
  f.s.sessionId = 'the lead’s session';
  const interventions = createInterventions({ resolve: f.intake.resolveIntervention, stopRemote: f.intake.stopRemoteRun });
  const callId = `dispatch:${[...f.s.calls.calls.keys()][0]}`;
  const receipt = await interventions.stopAgent('t', callId);
  assert.equal(receipt.status, 'queued');
  await f.until(() => f.records()[0]?.done === true && f.roleEnds.length === 1, 'the stopped run’s end');
  assert.equal(f.roleEnds[0].reason, 'killed');
  assert.equal(f.host.requests.filter(message => message.op === 'dispatch-stop').length, 1);
  // The ended command is gone once the kernel has reaped it; an orphan waits briefly for init to collect it.
  const pid = Number(fs.readFileSync(held, 'utf8'));
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } }, 'the role’s own command is reaped', 5000);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a lead whose SSH pane is restarting when its channel goes away is told of the ended run once its session is back', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t, { server: { AGENTRIX_FAKE_ROLE_TURN: 'ROLE_HOLD' } });
  const held = path.join(f.server, 'role-hold.pid'), watcher = fs.watch(fs.realpathSync.native(f.server));
  f.scope.defer(async () => watcher.close());
  const holding = f.scope.wait(new Promise(resolve => {
    watcher.on('change', () => { if (fs.existsSync(held)) resolve(); });
  }), 'the role’s own command', 30000);
  await f.turn('LEAD_ROLE');
  await holding;
  // The pane's restart takes its record away before the channel closes (app/terminal-lifecycle.cjs runPaneRestart).
  f.intake.sessions.delete('t');
  f.s.remoteConnection.close();
  await f.until(() => f.records()[0]?.done === true, 'the run’s end in the pane');
  assert.equal(f.roleEnds.length, 0, 'no lead to tell yet');
  const back = { ...f.s, calls: undefined, nativeRuntimeSessionId: null };
  f.intake.sessions.set('t', back);
  f.intake.bindDispatchInbox(back, { id: 'p', kind: 'ssh', path: f.folder });
  back.nativeRuntimeSessionId = 'the resumed session';
  await f.until(() => f.roleEnds.length === 1, 'the notice to the lead that is back');
  assert.equal(f.roleEnds[0].reason, 'killed');
  assert.equal(f.roomLines.get(f.records()[0]?.key ?? [...back.calls.calls.keys()][0]), 'stopped', 'the room line of the session that is back is drawn ended');
});

test('over SSH a codex run opens no room-only control connection and nothing serves room.ask, while a Claude broker run still binds', async () => {
  const pane = {};
  const calls = new Map();
  const team = {
    conductor: true,
    roles: [
      { id: 'orchestrator', kind: 'lead', enabled: true },
      { id: 'developer', kind: 'author', enabled: true, definition: { access: 'scoped' } },
      { id: 'backend', kind: 'author', enabled: true, definition: { access: 'scoped' } },
    ],
    effective: {
      orchestrator: { model: MODEL, effort: 'high' },
      developer: { model: MODEL, effort: 'low' },
      backend: { model: 'gpt-5.4', effort: 'high' },
    },
  };
  const project = { id: 'p', kind: 'ssh', path: '/srv/project' };
  const session = { agent: 'claude', nativeStructured: true, remoteConnection: pane };
  pane.appliedRouting = team;
  const regDeps = {
    sessions: new Map([['t', session]]),
    store: { findTerminal: id => id === 't' ? { project } : null },
    routing: { seatsInfo: () => team },
    callsOf: () => ({ byId: id => calls.get(id) ?? null }),
  };
  const control = createDispatchControl({ resolveRun: registration => resolveRegistration(regDeps, registration) });
  const tunnels = createControlTunnels({ accept: (...args) => control.accept(...args), createProcess: createRemoteClaudeProcess });
  const events = new (require('node:events').EventEmitter)();
  const inbox = new Map();
  const connection = Object.assign(pane, {
    events, closed: false,
    send(message) {
      if (message.op !== 'control-data') return;
      for (const line of Buffer.from(message.data, 'base64').toString('utf8').split('\n').filter(Boolean)) {
        const parsed = JSON.parse(line);
        const queue = inbox.get(message.connection);
        if (queue?.waiters.length) queue.waiters.shift().resolve(parsed);
        else if (queue) queue.items.push(parsed);
      }
    },
  });
  const nextFrame = id => {
    const queue = inbox.get(id);
    if (queue.items.length) return Promise.resolve(queue.items.shift());
    const d = Promise.withResolvers();
    queue.waiters.push(d);
    return d.promise;
  };
  const roleTools = { command: '/usr/bin/node', script: '/srv/dispatch.cjs', path: '/usr/bin' };
  const openConn = (connId, register) => {
    inbox.set(connId, { items: [], waiters: [] });
    const frame = { v: 1, type: 'register', projectId: 't', cwd: '/srv/project', allow: [], readOnly: true, ...register };
    tunnels.receive({ type: 'control-open', connection: connId, register: frame, roleTools }, connection);
    return nextFrame(connId);
  };
  const sendRequest = (connId, requestId, method, payload = {}) => {
    const data = Buffer.from(JSON.stringify({ v: 1, type: 'request', requestId, method, payload }) + '\n').toString('base64');
    tunnels.receive({ type: 'control-data', connection: connId, data }, connection);
    return nextFrame(connId);
  };
  calls.set('dispatch:codex-run', { dispatch: true, done: false, sourceAgent: 'codex', cwd: '/srv/project', role: '执行', readOnly: true,
    allowDigest: scopeDigest([]), seat: 'backend', seatSource: 'declared', requested: { model: 'gpt-5.4' } });
  calls.set('dispatch:claude-run', { dispatch: true, done: false, sourceAgent: 'claude', cwd: '/srv/project', role: '执行', readOnly: true,
    allowDigest: scopeDigest([]), seat: 'developer', seatSource: 'declared', requested: { model: MODEL } });
  try {
    for (const [id, register, code] of [[1, { purpose: 'room' }, 'dispatch.control_unbound'], [2, {}, 'dispatch.remote_project']]) {
      const refused = await openConn(id, { runId: 'codex-run', agent: 'codex', ...register });
      assert.deepEqual([refused.type, refused.code], ['refused', code]);
    }
    assert.equal((await openConn(3, { runId: 'claude-run', agent: 'claude' })).type, 'registered');
    assert.deepEqual(await sendRequest(3, 'r1', 'room.ask', { to: 'backend', question: 'Ready?' }),
      { v: 1, type: 'result', requestId: 'r1', ok: false, error: 'unsupported_request' });
  } finally {
    control.close();
  }
});

test('Claude worker resolves stashed SSH broker images on start and intervention and keeps unconsumed stashes for resume', async t => {
  const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-broker-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = 'data:image/png;base64,' + Buffer.from('synthetic-png-bytes').toString('base64');
  const fake = fakeSdk({ auto: false });
  const claude = createClaudeRuntime({
    directory: dir, safeStorage, loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
  });
  claude.credentials.save(key);
  t.after(() => claude.close());

  const stash = new Map();
  let consumedCount = 0;
  let handler, onControl;
  const run = { runId: randomUUID(), projectId: 'pane-1', cwd: dir, worktree: dir, allow: ['src/**'], readOnly: false };
  const stream = { emit() {}, onControl(fn) { onControl = fn; return () => { onControl = null; }; } };
  registerClaudeWorker({
    control: { onRequest(name, fn) { if (name === 'claude-sdk.run') handler = fn; } },
    claude, env: () => ({ PATH: '' }),
    resolveBrokerImages: (boundRun, refs) => {
      assert.equal(boundRun.projectId, run.projectId);
      assert.equal(boundRun.runId, run.runId);
      const list = refs.flatMap(ref => stash.get(ref) ?? []);
      if (!list.length) return null;
      return { images: list, consume: () => { consumedCount++; for (const ref of refs) stash.delete(ref); } };
    },
  });
  const until = async fn => { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('timed out'); };

  // 1. Missing/expired ref fails start before creating a query, with the contract Chinese sentence.
  const expiredRef = randomUUID();
  await assert.rejects(handler(run, { prompt: 'hello', model: MODEL, effort: 'high', imageRefs: [expiredRef] }, stream), /图片附件已过期或不可用，请重新发送。/);
  assert.equal(fake.calls.length, 0);

  // 2. Invalid imageRefs (over 4 or combined with inline images) or oversized resolved payload (> 4 MiB) are rejected.
  const fiveRefs = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await assert.rejects(handler(run, { prompt: 'hello', model: MODEL, effort: 'high', imageRefs: fiveRefs }, stream), /invalid field imageRefs/);
  await assert.rejects(handler(run, { prompt: 'hello', model: MODEL, effort: 'high', images: [png], imageRefs: [randomUUID()] }, stream), /invalid field imageRefs/);
  const bigRef = randomUUID();
  stash.set(bigRef, ['data:image/png;base64,' + Buffer.alloc(4 * 1024 * 1024 + 1, 1).toString('base64')]);
  await assert.rejects(handler(run, { prompt: 'hello', model: MODEL, effort: 'high', imageRefs: [bigRef] }, stream), /图片附件已过期或不可用，请重新发送。/);
  stash.delete(bigRef);

  // 3. Valid launch ref + intervention ref: stashes stay alive until consumed.
  const startRef = run.runId, interveneRef = randomUUID(), unconsumedRef = randomUUID();
  stash.set(startRef, [png]);
  stash.set(interveneRef, [png]);
  stash.set(unconsumedRef, [png]);

  const task = handler(run, { prompt: 'inspect', model: MODEL, effort: 'high', imageRefs: [startRef] }, stream);
  await until(() => fake.inputs.length === 1);
  assert.ok(Array.isArray(fake.inputs[0].message.content) && fake.inputs[0].message.content.some(block => block.type === 'image'));
  assert.equal(stash.has(startRef), true, 'stash stays until consumed');

  // Invalid or expired intervention imageRef returns coded rejection without harming the turn.
  assert.deepEqual(await onControl({ messageId: randomUUID(), type: 'intervene', text: 'bad', imageRef: 'not-a-uuid' }), { status: 'rejected', reason: 'invalid_images' });
  assert.deepEqual(await onControl({ messageId: randomUUID(), type: 'intervene', text: 'both', images: [png], imageRef: interveneRef }), { status: 'rejected', reason: 'invalid_images' });
  assert.deepEqual(await onControl({ messageId: randomUUID(), type: 'intervene', text: 'gone', imageRef: expiredRef }), { status: 'rejected', reason: 'image_expired' });

  // Valid intervention imageRef resolves and injects images.
  assert.equal(await onControl({ messageId: interveneRef, type: 'intervene', text: 'follow-up', imageRef: interveneRef }), 'queued');
  await until(() => fake.inputs.length === 2);
  assert.ok(Array.isArray(fake.inputs[1].message.content) && fake.inputs[1].message.content.some(block => block.type === 'image'));
  assert.equal(stash.has(interveneRef), true, 'intervene stash stays until consumed');

  // Consume start input and intervene input via SDK results.
  fake.emit({ type: 'result', uuid: 'r1', user_message_uuid: fake.inputs[0].uuid, total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 1 });
  await until(() => !stash.has(startRef));
  // Queue another intervention whose image will NOT be consumed before the turn ends (simulating auto-resume handoff).
  assert.equal(await onControl({ messageId: unconsumedRef, type: 'intervene', text: 'late', imageRef: unconsumedRef }), 'queued');
  await until(() => fake.inputs.length === 3);
  fake.emit({ type: 'result', uuid: 'r2', user_message_uuid: fake.inputs[1].uuid, total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 0 });
  await until(() => !stash.has(interveneRef));
  // End the query before unconsumedRef is consumed, simulating an automatic --resume handoff.
  fake.end();
  await task;

  // Unconsumed stash survives worker end so an automatic --resume can resolve it.
  assert.equal(stash.has(unconsumedRef), true, 'unconsumed stash retained for auto-resume');
  assert.equal(consumedCount, 2);
  const resumed = handler(run, { prompt: 'late', model: MODEL, effort: 'high', resume: randomUUID(), imageRefs: [unconsumedRef] }, stream);
  await until(() => fake.inputs.length === 4);
  assert.ok(Array.isArray(fake.inputs[3].message.content) && fake.inputs[3].message.content.some(block => block.type === 'image'));
  fake.emit({ type: 'result', uuid: 'r3', user_message_uuid: fake.inputs[3].uuid, total_cost_usd: 0.1, modelUsage: {}, queued_turn_count: 0 });
  await resumed;
  assert.equal(stash.has(unconsumedRef), false, 'resumed stash consumed');
});

test('native-session host serves no room.ask and injects resolveBrokerImages into registerClaudeWorker', async () => {
  const { createNativeHost } = require('../electron/features/native-session/host.cjs');
  const handlers = new Map(), resolved = [];
  let workerOptions;
  const project = { id: 'proj-ssh', kind: 'ssh', path: '/srv/project' };
  const fakeControl = {
    onRequest(method, fn) { handlers.set(method, fn); },
    listen: async () => ({ address: 'fake' }),
  };
  const deps = {
    adapterOf: () => ({ native: { load: () => () => ({ create: () => ({}), usage: { summary: () => ({}) } }) } }),
    loadDispatchControl: async () => ({ createDispatchControl: () => fakeControl }),
    loadTeamLocator: () => ({ locateTeam: async () => null }),
    loadDispatchRegistration: () => ({ resolveRegistration: async () => ({ refused: 'dispatch.control_unbound' }) }),
    createControlTunnels: () => ({}),
    store: { findTerminal: id => id === 'pane-ssh' ? { project } : null, settings: {} },
    roomHost: {},
    resolveBrokerImages: (run, refs) => { resolved.push({ run, refs }); return { images: ['data:image/png;base64,AA=='], consume() {} }; },
    app: { getPath: () => os.tmpdir(), isPackaged: false, getVersion: () => '0.0.0' },
    path, safeStorage, createSdkLoader: () => async () => ({}), netRequest: () => () => {}, electronNet: null,
    inspectClaude: async () => ({}), resolveClaudeExecutable: async () => null, checkClaude: async () => {},
    generatedImages: { render: () => {}, settle: () => {} }, t: text => text, codexExecutable: async () => null,
    codexAccounts: { watch: () => ({ dispose() {} }), resetAtLimit: async () => {} },
    createNativeSessions: () => ({}),
    registerClaudeWorker: options => { workerOptions = options; },
    claudeBackgroundEnvironment: env => env, withoutAppImage: env => env,
    roleResultServer: () => null, sessions: new Map(), nativeSpecs: new Map(), seatModelRuntimes: { codex: new Set(), claude: new Set() },
    report: error => { throw error; },
  };
  const nativeHost = createNativeHost(deps);
  await nativeHost.initializeNativeSessions();

  assert.equal(handlers.has('room.ask'), false);

  assert.equal(typeof workerOptions?.resolveBrokerImages, 'function');
  const out = workerOptions.resolveBrokerImages({ projectId: 'pane-ssh', runId: 'run-ssh' }, ['ref-1']);
  assert.deepEqual(out.images, ['data:image/png;base64,AA==']);
  assert.equal(typeof out.consume, 'function');
  assert.equal(resolved.length, 1);
});

test('real dispatch-intake wired into real registerClaudeWorker releases consumed stashes past 32 images and preserves unconsumed auto-resume', async t => {
  const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-real-broker-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]).toString('base64');
  const fake = fakeSdk({ auto: false });
  const claude = createClaudeRuntime({
    directory: dir, safeStorage, loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
  });
  claude.credentials.save(key);
  t.after(() => claude.close());

  const sessions = new Map([['pane-real', { terminalId: 'pane-real' }]]);
  const intake = createDispatchIntake({ sessions, store: { findTerminal: () => null }, send() {}, broadcast() {}, report: assert.fail });
  let handler, onControl;
  registerClaudeWorker({
    control: { onRequest(name, fn) { if (name === 'claude-sdk.run') handler = fn; } },
    claude, env: () => ({ PATH: '' }),
    resolveBrokerImages: (boundRun, refs) => intake.resolveBrokerImages(boundRun, refs),
  });
  const until = async fn => { for (let i = 0; i < 500; i++) { if (fn()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('timed out'); };
  const run = { runId: randomUUID(), projectId: 'pane-real', cwd: dir, worktree: dir, allow: ['src/**'], readOnly: false };
  const stream = { emit() {}, onControl(fn) { onControl = fn; return () => { onControl = null; }; } };

  // Start image is retained until SDK consumes it, then released.
  intake.stashBrokerImages('pane-real', run.runId, run.runId, [png], { kind: 'launch' });
  const task = handler(run, { prompt: 'start', model: MODEL, effort: 'high', imageRefs: [run.runId] }, stream);
  await until(() => fake.inputs.length === 1);
  assert.ok(intake.resolveBrokerImages(run, [run.runId]), 'start image stays stashed before consumption');
  fake.emit({ type: 'result', uuid: 'r0', user_message_uuid: fake.inputs[0].uuid, total_cost_usd: 0.01, modelUsage: {}, queued_turn_count: 1 });
  await until(() => intake.resolveBrokerImages(run, [run.runId]) === null);

  // Send 35 consecutive image interventions (> 32 quota): each consumed intervention frees its slot immediately.
  for (let i = 0; i < 35; i++) {
    const ref = randomUUID();
    intake.stashBrokerImages('pane-real', run.runId, ref, [png], { kind: 'intervene' });
    assert.equal(await onControl({ messageId: ref, type: 'intervene', text: `img-${i}`, imageRef: ref }), 'queued');
    await until(() => fake.inputs.length === i + 2);
    fake.emit({ type: 'result', uuid: `ri-${i}`, user_message_uuid: fake.inputs[i + 1].uuid, total_cost_usd: 0.01, modelUsage: {}, queued_turn_count: 1 });
    await until(() => intake.resolveBrokerImages(run, [ref]) === null);
  }

  // Unconsumed intervention survives worker end for auto-resume, then clears once consumed on resume.
  const resumeRef = randomUUID();
  intake.stashBrokerImages('pane-real', run.runId, resumeRef, [png], { kind: 'intervene' });
  assert.equal(await onControl({ messageId: resumeRef, type: 'intervene', text: 'late', imageRef: resumeRef }), 'queued');
  await until(() => fake.inputs.length === 37);
  fake.end();
  await task;
  assert.deepEqual(intake.resolveBrokerImages(run, [resumeRef])?.images, [png], 'unconsumed stash survives for auto-resume');

  const resumed = handler(run, { prompt: 'late', model: MODEL, effort: 'high', resume: randomUUID(), imageRefs: [resumeRef] }, stream);
  await until(() => fake.inputs.length === 38);
  fake.emit({ type: 'result', uuid: 'rr', user_message_uuid: fake.inputs[37].uuid, total_cost_usd: 0.01, modelUsage: {}, queued_turn_count: 0 });
  await resumed;
  assert.equal(intake.resolveBrokerImages(run, [resumeRef]), null, 'resumed stash freed on consumption');
});

test('SSH Claude startup image_expired and image_rejected propagate across worker, dispatch-control, dispatch and room-launch', async t => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agx-ssh-img-err-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'project');
  fs.mkdirSync(cwd, { mode: 0o700 });
  const png = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]).toString('base64');
  const sessions = new Map([['pane-err', { terminalId: 'pane-err' }]]);
  const intake = createDispatchIntake({ sessions, store: { findTerminal: () => null }, send() {}, broadcast() {}, report: assert.fail });
  const control = createDispatchControl({
    resolveRun: req => ({ run: { runId: req.runId, projectId: req.projectId, cwd: req.cwd, agent: 'claude', allow: req.allow, readOnly: false, remote: { roleServer: () => ({}) } } }),
  });
  t.after(() => control.close());
  const rejectClaude = {
    create: () => ({ async start() {}, async send() { return { status: 'rejected' }; }, async close() {} }),
  };
  registerClaudeWorker({
    control, claude: rejectClaude, env: () => ({ PATH: '' }),
    resolveBrokerImages: (boundRun, refs) => intake.resolveBrokerImages(boundRun, refs),
  });
  const { address } = await control.listen();
  const bootstrap = path.join(dir, 'bootstrap.json');
  fs.writeFileSync(bootstrap, JSON.stringify({ controlAddress: address, controlCapability: 'cap', sessionKey: 'key', projectId: 'pane-err' }), { mode: 0o600 });

  async function runScenario(expireBeforeStart) {
    let startFailed = null;
    const launch = createRoomLaunch({
      integrationDir, current: () => true, admit: async () => true, unadmit() {},
      stashBrokerImages: (room, runId, refId, imgs, opts) => intake.stashBrokerImages(room.terminalId, runId, refId, imgs, opts),
      clearBrokerImages: (room, runId) => intake.clearBrokerImages(room.terminalId, runId),
      remoteLaunch: async (_room, payload) => {
        if (expireBeforeStart) intake.clearBrokerImages('pane-err', payload.runId);
        const manifest = path.join(dir, `img-${payload.runId}.json`);
        const brief = path.join(dir, `brief-${payload.runId}.md`), out = path.join(dir, `out-${payload.runId}.md`);
        fs.writeFileSync(manifest, JSON.stringify({ brokerImageRef: payload.brokerImageRef }), { mode: 0o600 });
        fs.writeFileSync(brief, payload.text, { mode: 0o600 });
        const env = { PATH: process.env.PATH, AGENTRIX_REMOTE_ROLE_TOOLS: '1', AGENTRIX_BOOTSTRAP: bootstrap,
          AGENTRIX_ROOM_IMAGES_FILE: manifest, AGENTRIX_ROOM_OWNER_MESSAGE_ID: payload.messageId,
          ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }) };
        await dispatch.run(['claude', '--role', 'exec', '--title', payload.title, '--model', MODEL, '--effort', 'high',
          '--permission', 'acceptEdits', '--cwd', cwd, '--brief', brief, '--out', out, '--allow', '**'], {
          env, stdout: null, resolveExecutable: () => assert.fail('claude uses broker'),
          detached: { id: payload.runId, admitted() {}, activity() {}, refusals() {}, executionExited() {}, deferArtifactSettlement() {} },
          onEvent: event => { if (event.type === 'dispatch.start-failed') startFailed = event; },
        });
        return { status: 'failed', code: startFailed?.code, reason: startFailed?.message };
      },
    });
    const room = { project: { id: 'p', kind: 'ssh' }, terminalId: 'pane-err', cwd: '/srv/project', roles: [{ id: 'dev', name: '开发' }] };
    const result = await launch(room, { id: 'dev', name: '开发', agent: 'claude', access: 'all' }, {
      messageId: randomUUID(), text: '看这张图', images: [png],
    });
    return { startFailed, result };
  }

  const expired = await runScenario(true);
  assert.equal(expired.startFailed?.code, 'image_expired');
  assert.equal(expired.result.reason, '图片附件已过期或不可用，请重新发送。');

  const rejected = await runScenario(false);
  assert.equal(rejected.startFailed?.code, 'image_rejected');
  assert.equal(rejected.result.reason, '这个角色收不了图片：当前会话拒绝了附件。');
});

test('older SSH helper size refusals renew, including >2 MiB channel closes on RemoteConnection, while current refusals never blame an old helper', async t => {
  const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
  const en = require('../electron/locales/en.json');
  t.mock.timers.enable({ apis: ['setTimeout'] });

  async function realRemote(onClaudeLead) {
    let channel, sent = 0;
    const link = {
      attach(conn) { channel = conn; return 1; },
      detach() {},
      send(message) {
        if (message.op === 'open') queueMicrotask(() => channel.receive({ type: 'ready', info: { root: '/srv/project' } }));
        if (message.op === 'claude-lead') { sent++; queueMicrotask(() => onClaudeLead(channel, message)); }
        return true;
      },
    };
    const remote = new RemoteConnection({ id: 't', path: '/srv/project', ssh: {} },
      { integrationDir, auth: { hasPending: () => false } }, () => link);
    await remote.ready;
    t.after(() => remote.close());
    return { remote, sent: () => sent };
  }

  const legacyCases = [
    ['legacy >512 KiB guide', { conductor: true, seatsMap: { dev: { model: 'sonnet' } } },
      { key: 'a'.repeat(64), text: 'g'.repeat(512 * 1024 + 1) },
      (ch, msg) => ch.receive({ type: 'response', id: msg.id, ok: false, error: 'Could not update routing seats.' })],
    ['legacy >8 KiB seats', { conductor: true, seatsMap: { pad: 'x'.repeat(8192) } }, null,
      (ch, msg) => ch.receive({ type: 'response', id: msg.id, ok: false, error: 'Could not update routing seats.' })],
    ['legacy >2 MiB guide closes channel', { conductor: true, seatsMap: {} },
      { key: 'b'.repeat(64), text: 'g'.repeat(2 * 1024 * 1024) },
      ch => ch.receive({ type: 'error', error: '远程请求过大。' })],
    ['legacy >2 MiB quote-heavy JSON closes channel', { conductor: true, seatsMap: {} },
      { key: 'c'.repeat(64), text: '"'.repeat(1100 * 1024) },
      ch => ch.receive({ type: 'error', error: '远程请求过大。' })],
  ];

  for (const [label, lead, guide, respond] of legacyCases) {
    const errors = [];
    const { remote, sent } = await realRemote(respond);
    await refreshRemoteRouting(remote, lead, { effective: lead.seatsMap, roles: [] }, {
      bound: () => true, changed: () => assert.fail(label), failed: error => errors.push(error), guide, t: text => text,
    });
    t.mock.timers.tick(120000);
    assert.equal(sent(), 1, `${label}: never retried`);
    assert.equal(remote.routingPending, undefined, `${label}: pending cleared`);
    assert.equal(errors.length, 1, `${label}: reported once`);
    assert.match(errors[0].message, /版本较旧.*重新连接 SSH/, `${label}: explains older helper and renewal`);
    assert.match(en[errors[0].message] ?? '', /older version.*Reconnect SSH/i, `${label}: translated in en.json`);
  }

  // Current helper size refusals stop retrying immediately but never blame an older server helper.
  const currentCases = [
    ['current helper guide too large', { conductor: true, seatsMap: {} }, { key: 'd'.repeat(64), text: 'short' },
      (ch, msg) => ch.receive({ type: 'response', id: msg.id, ok: false, error: 'Remote routing guide is too large.' }),
      /Remote routing guide is too large\./],
    ['current helper seats too large', { conductor: true, seatsMap: { pad: 'x'.repeat(16 * 1024) } }, null,
      (ch, msg) => ch.receive({ type: 'response', id: msg.id, ok: false, error: 'Routing seat snapshot too large.' }),
      /Routing seat snapshot too large\./],
    ['current helper >5.5 MiB frame closes channel', { conductor: true, seatsMap: {} },
      { key: 'e'.repeat(64), text: 'g'.repeat(5700 * 1024) },
      ch => ch.receive({ type: 'error', error: '远程请求过大。' }),
      /^远程请求过大。$/],
  ];

  for (const [label, lead, guide, respond, expected] of currentCases) {
    const errors = [];
    const { remote, sent } = await realRemote(respond);
    await refreshRemoteRouting(remote, lead, { effective: lead.seatsMap, roles: [] }, {
      bound: () => true, changed: () => assert.fail(label), failed: error => errors.push(error), guide, t: text => text,
    });
    t.mock.timers.tick(120000);
    assert.equal(sent(), 1, `${label}: never retried`);
    assert.equal(remote.routingPending, undefined, `${label}: pending cleared`);
    assert.equal(errors.length, 1, `${label}: reported once`);
    assert.match(errors[0].message, expected, `${label}: preserves current helper error`);
    assert.doesNotMatch(errors[0].message, /版本较旧|older version/i, `${label}: does not blame an older helper`);
  }

  // Non-size failures on small payloads still retry as before.
  let retries = 0;
  const smallRemote = { connected: true, closed: false, exited: false, request: async () => { retries++; throw new Error('Could not update routing seats.'); } };
  await refreshRemoteRouting(smallRemote, { conductor: true, seatsMap: { dev: { model: 'sonnet' } } }, { effective: {}, roles: [] }, {
    bound: () => true, changed() {}, failed() {}, guide: { key: 'f'.repeat(64), text: 'small' },
  });
  t.mock.timers.tick(500);
  await smallRemote.routingPending?.attempt;
  assert.equal(retries, 2, 'transient small-payload rejection still retries');
  smallRemote.routingPending?.cancel();
});
