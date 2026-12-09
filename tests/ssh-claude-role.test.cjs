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
const { writeSeatMap } = require('../electron/features/agents/call-seat.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { callRun } = require('../electron/app/room-runs.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { roleResultServer } = require('../integration/role-artifacts.cjs');
const dispatch = require('../integration/dispatch.cjs');
const { fixtureProcesses } = require('./fixtures/claude-sdk-processes.cjs');
const { claudeHost } = require('./helpers/ssh-fixture.cjs');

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
  'AGENTRIX_SOCKET', 'AGENTRIX_NOTIFY_FILE', 'AGENTRIX_READING_NOTE_FILE', 'AGENTRIX_ROOT', 'AGENTRIX_PYTHON'];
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

test('a pane runs at most its team’s size of SSH Claude roles at once, and the one past it says so', { skip, timeout: 60000 }, async t => {
  const f = await sshRole(t, { members: ['developer'] }), first = f.start({ turn: 'HOLD' });
  const child = await f.running(first);
  const second = f.start({ turn: 'ROLE_EDITS' });
  assert.notEqual(await second.status, 0);
  assert.match(second.told(), /dispatch\.role_limit/);
  assert.equal(f.opened().length, 1);
  process.emit('SIGTERM');
  assert.notEqual(await first.status, 0);
  await f.exited(child);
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

test('a Claude role the server has no room for says so: the worker’s limit is the lead’s two and one per other team member', { skip, timeout: 60000 }, async t => {
  const { MAX_ENABLED_ROLES } = await import('../electron/features/routing/role-rules.mjs');
  const source = fs.readFileSync(path.join(integrationDir, 'remote-worker.py'), 'utf8');
  assert.equal(Number(eval(/^CLAUDE_PROCESS_LIMIT = (.+)$/m.exec(source)[1])), 2 + MAX_ENABLED_ROLES - 1);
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
  assert.deepEqual(bound.limit, { pane: d.connection, size: 2 });
  assert.equal(bound.run.readOnly, false, 'a developer seat declared writable');
  assert.equal((await d.resolve({ via: { connection: {}, channel: d.channel } })).refused, 'dispatch.session_mismatch');
  assert.equal((await d.resolve({ allow: ['other.txt'] })).refused, 'dispatch.control_unbound');
  assert.equal((await d.resolve({ cwd: '/srv' })).refused, 'dispatch.control_unbound');
  assert.equal((await declaredRun({ done: true }).resolve()).refused, 'dispatch.unknown_run', 'a finished run');
  assert.equal((await declaredRun({ sourceAgent: 'codex' }).resolve()).refused, 'dispatch.control_unbound', 'another CLI');
  assert.equal((await declaredRun({ seat: 'outsider' }).resolve()).refused, 'dispatch.off_team');
  assert.equal((await declaredRun({ offTeam: true }).resolve()).refused, 'dispatch.off_team');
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
  const held = path.join(f.server, 'role-hold.pid'), watcher = fs.watch(f.server);
  t.after(() => watcher.close());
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
  const held = path.join(f.server, 'role-hold.pid'), watcher = fs.watch(f.server);
  t.after(() => watcher.close());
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
  assert.throws(() => process.kill(Number(fs.readFileSync(held, 'utf8')), 0), { code: 'ESRCH' });
});

test('a lead whose SSH pane is restarting when its channel goes away is told of the ended run once its session is back', { skip, timeout: 120000 }, async t => {
  const f = await sshLead(t, { server: { AGENTRIX_FAKE_ROLE_TURN: 'ROLE_HOLD' } });
  const held = path.join(f.server, 'role-hold.pid'), watcher = fs.watch(f.server);
  t.after(() => watcher.close());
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
