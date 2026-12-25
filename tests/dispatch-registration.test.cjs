const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveRegistration, resolveRemoteRegistration, scopeDigest } = require('../electron/features/agents/dispatch-registration.cjs');
const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
const { createTeamLocator } = require('../electron/features/team/team-locate.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-registration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: path.join(root, 'main') };
  const session = { sessionKey: 'synthetic-session', controlCapability: 'synthetic-capability', agent: 'claude', nativeStructured: false };
  const worker = { id: 'worker', cwd: path.join(root, 'worktree'), agent: 'claude', role: '执行', allow: ['src/**'] };
  fs.mkdirSync(project.path); fs.mkdirSync(worker.cwd);
  const common = path.join(root, '.git'), team = { live: () => [worker] }, asked = [];
  const locations = new Map([project.path, worker.cwd].map(cwd => [cwd, { status: 'found', common, team }]));
  const deps = { sessions: new Map([['terminal', session]]), store: { findTerminal: () => ({ project }) },
    locateTeam: async (cwd, options) => { asked.push(cwd); const result = locations.get(cwd); return options?.details ? result : result?.team || null; } };
  const registration = { runId: worker.id, projectId: 'terminal', sessionKey: session.sessionKey, capability: session.controlCapability,
    cwd: worker.cwd, agent: worker.agent, allow: worker.allow, readOnly: false };
  return { root, project, session, worker, common, locations, deps, registration, asked };
}

test('a worker in a worktree registers against the board its helper admitted it on; a board from another Git common directory is refused with project_mismatch; a worker outside Git is bound from its authenticated declaration and no wider', async t => {
  const f = fixture(t);
  const first = await resolveRegistration(f.deps, f.registration);
  assert.equal(first.run.cwd, f.worker.cwd); assert.ok(f.asked.includes(f.worker.cwd), 'look up the board from the worker cwd');
  assert.equal(first.run.leadMode, 'native');
  f.locations.set(f.worker.cwd, { status: 'found', common: path.join(f.root, 'other.git'), team: { live: () => [f.worker] } });
  assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: 'dispatch.project_mismatch', leadMode: 'native' });
  f.locations.set(f.worker.cwd, { status: 'outside_git', common: null, team: null });
  const declared = { ...f.registration, readOnly: true, allow: ['docs/**'], leadMode: 'native', local: false, worktree: f.root };
  const outside = (await resolveRegistration(f.deps, declared)).run;
  assert.deepEqual(outside, { runId: declared.runId, projectId: declared.projectId, agent: 'claude', cwd: declared.cwd,
    worktree: declared.cwd, allow: ['docs/**'], readOnly: true, local: true, leadMode: 'native', seat: null });
  declared.allow.push('**'); assert.deepEqual(outside.allow, ['docs/**'], 'later declaration mutations cannot widen a binding');
});

test('registration checks current authentication before and after the asynchronous board lookup', async t => {
  const f = fixture(t);
  assert.deepEqual(await resolveRegistration(f.deps, { ...f.registration, sessionKey: 'stale' }), { refused: 'dispatch.session_mismatch' });
  assert.deepEqual(await resolveRegistration(f.deps, { ...f.registration, capability: 'wrong' }), { refused: 'dispatch.control_unbound' });
  assert.deepEqual(f.asked, []);
  const locate = f.deps.locateTeam;
  f.deps.locateTeam = async (...args) => { const result = await locate(...args); f.session.sessionKey = 'rotated'; return result; };
  assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: 'dispatch.session_mismatch' });
});

test('an Antigravity lead can register roles when it runs as a native session', async t => {
  const f = fixture(t);
  f.worker.agent = f.registration.agent = 'agy';
  assert.equal((await resolveRegistration(f.deps, f.registration)).run.agent, 'agy');
  f.session.agent = 'agy';
  assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: 'dispatch.control_unbound' });
  f.session.nativeStructured = true;
  assert.equal((await resolveRegistration(f.deps, f.registration)).run.leadMode, 'native-independent');
});

test('a Git error, timeout, missing team or missing run cannot become a boardless registration', async t => {
  const f = fixture(t);
  for (const status of ['git_error', 'no_team']) {
    f.locations.set(f.worker.cwd, { status, common: f.common, team: null });
    assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: status === 'no_team' ? 'dispatch.unknown_run' : 'dispatch.project_mismatch', leadMode: 'native' });
  }
  f.locations.set(f.worker.cwd, { status: 'found', common: f.common, team: { live: () => [] } });
  assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: 'dispatch.unknown_run', leadMode: 'native' });
  f.locations.set(f.worker.cwd, { status: 'found', common: f.common, team: { live() { throw new Error('synthetic board loss'); } } });
  assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: 'dispatch.unknown_run', leadMode: 'native' });
  f.locations.set(f.project.path, { status: 'git_error', common: null, team: null });
  f.locations.set(f.worker.cwd, { status: 'found', common: f.common, team: { live: () => [f.worker] } });
  assert.deepEqual(await resolveRegistration(f.deps, f.registration), { refused: 'dispatch.project_mismatch', leadMode: 'native' });
});

test('board scope and lead mode come from main and the admitted run, never a wider declaration', async t => {
  const f = fixture(t);
  f.worker.readOnly = true;
  for (const [agent, nativeStructured, leadMode] of [['claude', false, 'native'], ['claude', true, 'native'], ['codex', true, 'codex']]) {
    Object.assign(f.session, { agent, nativeStructured });
    const { run } = await resolveRegistration(f.deps, { ...f.registration, allow: ['**'], readOnly: false, leadMode: 'forged' });
    assert.equal(run.leadMode, leadMode); assert.deepEqual(run.allow, ['src/**']); assert.equal(run.readOnly, true);
    assert.equal(run.agent, 'claude'); assert.equal(run.projectId, 'terminal');
  }
  assert.deepEqual(await resolveRegistration(f.deps, { ...f.registration, agent: 'codex' }), { refused: 'dispatch.control_unbound', leadMode: 'codex' });
});

test('outside-Git declarations require a bounded relative scope and cannot claim another worktree', async t => {
  const f = fixture(t); f.locations.set(f.worker.cwd, { status: 'outside_git', common: null, team: null });
  for (const patch of [{ cwd: 'relative' }, { agent: 'other' }, { allow: ['../outside/**'] }, { allow: ['/absolute/**'] },
    { allow: ['C:/absolute/**'] }, { allow: ['src\n/**'] }, { allow: [null] }, { allow: 'src/**' }, { readOnly: 'false' }]) {
    assert.deepEqual(await resolveRegistration(f.deps, { ...f.registration, ...patch }), { refused: 'dispatch.control_unbound', leadMode: 'native' });
  }
  const { run } = await resolveRegistration(f.deps, { ...f.registration, allow: [], worktree: f.root });
  assert.equal(run.readOnly, true, 'without a declared write scope a boardless run is read-only');
  assert.equal(run.worktree, f.worker.cwd);
});

test('one asynchronous team lookup distinguishes outside Git, failed Git and a repository without team state', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-registration-locate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git'));
  let answer = { error: Object.assign(new Error('synthetic'), { code: 128 }), stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' };
  const calls = [], locate = createTeamLocator({ execFile(file, args, options, done) {
    calls.push({ file, args, options }); queueMicrotask(() => done(answer.error || null, answer.stdout || '', answer.stderr || ''));
  } });
  assert.equal((await locate(root, { details: true })).status, 'outside_git');
  answer = { error: Object.assign(new Error('synthetic'), { code: 128 }), stderr: 'fatal: detected dubious ownership in repository\n' };
  assert.equal((await locate(root, { details: true })).status, 'git_error');
  answer = { error: Object.assign(new Error('synthetic'), { killed: true, signal: 'SIGTERM' }) };
  assert.equal((await locate(root, { details: true })).status, 'git_error');
  answer = { stdout: '.git\n' };
  const missing = await locate(root, { details: true });
  assert.equal(missing.status, 'no_team'); assert.equal(missing.common, fs.realpathSync.native(path.join(root, '.git')));
  assert.equal(await locate(root), null, 'existing readers still receive a team or null');
  fs.mkdirSync(path.join(root, '.git', 'agentrix'));
  assert.equal((await locate(root, { details: true })).status, 'no_team', 'an incomplete team folder is not an admission board');
  fs.mkdirSync(path.join(root, '.git', 'agentrix', 'board'), { recursive: true });
  const [found, team] = await Promise.all([locate(root, { details: true }), locate(root)]);
  assert.equal(found.status, 'found'); assert.equal(found.team.board, team.board); assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call.file === 'git' && call.args.join(' ') === 'rev-parse --git-common-dir'));
});

test('a synchronous Git launch error is a status and is never cached as outside Git', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-registration-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const locate = createTeamLocator({ execFile() { calls++; throw new Error('synthetic launch failure'); } });
  assert.equal((await locate(root, { details: true })).status, 'git_error');
  assert.equal(await locate(root), null); assert.equal(calls, 2);
});

test('outside-Git cwd cannot contain the owning project or bypass a Git project board', async t => {
  const f = fixture(t);
  const sub = path.join(f.project.path, 'sub');
  fs.mkdirSync(sub);
  f.locations.set(f.root, { status: 'outside_git', common: null, team: null });
  const ancestor = await resolveRegistration(f.deps, { ...f.registration, cwd: f.root, allow: ['main/electron/**'] });
  assert.equal(ancestor.refused, 'dispatch.project_mismatch', 'an ancestor declaration could write into the project without its board');
  f.locations.set(sub, { status: 'outside_git', common: null, team: null });
  const nested = await resolveRegistration(f.deps, { ...f.registration, cwd: sub, allow: ['src/**'] });
  assert.equal(nested.refused, 'dispatch.project_mismatch', 'a boardless subfolder lookup cannot bypass a Git project');
  f.locations.set(f.worker.cwd, { status: 'outside_git', common: null, team: null });
  const allowed = await resolveRegistration(f.deps, f.registration);
  assert.equal(allowed.run.cwd, f.worker.cwd, 'a separate outside-Git folder keeps its admitted scope');
});

test('non-Git project admits roles at project root and subfolders, while still refusing its parent directory', async t => {
  const f = fixture(t);
  const sub = path.join(f.project.path, 'packages', 'api');
  fs.mkdirSync(sub, { recursive: true });
  for (const dir of [f.root, f.project.path, sub]) f.locations.set(dir, { status: 'outside_git', common: null, team: null });
  const atRoot = await resolveRegistration(f.deps, { ...f.registration, cwd: f.project.path, allow: ['src/**'] });
  assert.equal(atRoot.run.cwd, f.project.path);
  assert.deepEqual(atRoot.run.allow, ['src/**']);
  assert.equal(atRoot.run.readOnly, false);
  const inSub = await resolveRegistration(f.deps, { ...f.registration, cwd: sub, allow: ['index.js'] });
  assert.equal(inSub.run.cwd, sub);
  assert.deepEqual(inSub.run.allow, ['index.js']);
  const atParent = await resolveRegistration(f.deps, { ...f.registration, cwd: f.root, allow: ['main/src/**'] });
  assert.deepEqual(atParent, { refused: 'dispatch.project_mismatch', leadMode: 'native' });
});

test('an undetected terminal agent uses the Codex lead mode and therefore the Settings path', async t => {
  const f = fixture(t); delete f.session.agent;
  const result = await resolveRegistration(f.deps, f.registration);
  assert.equal(result.run?.leadMode, 'codex'); assert.equal(f.session.agent, undefined);
});

test('legacy team lookup retains an incomplete team while registration details require a board', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-registration-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git', 'agentrix'), { recursive: true });
  let calls = 0;
  const locate = createTeamLocator({ execFile(_file, _args, _options, done) { calls++; queueMicrotask(() => done(null, '.git\n')); } });
  const team = await locate(root);
  assert.ok(team, 'the sub-agent feed must not cache null solely because the board is absent');
  assert.equal(team.board, path.join(fs.realpathSync.native(root), '.git', 'agentrix', 'board'));
  assert.equal((await locate(root, { details: true })).status, 'no_team');
  assert.equal(calls, 1, 'both views share the same Git lookup');
});

test('Dispatch names its agent imports and stays within the boundary caps', () => {
  const { parseBoundary } = require('../scripts/module-boundaries.cjs');
  const boundary = parseBoundary('integration/BOUNDARY.md', fs.readFileSync(path.join(__dirname, '../integration/BOUNDARY.md'), 'utf8'));
  const imports = boundary.sections['May import'].map(line => /`([^`]+)`/.exec(line)[1]);
  for (const file of ['token-rate.cjs', 'agent-settings.cjs', 'codex-account-usage.cjs']) assert.ok(imports.includes(`electron/features/agents/${file}`), file);
  assert.ok(!imports.some(file => file.startsWith('electron/features/agents/') && file.includes('*')));
  assert.ok(imports.length <= 12); assert.deepEqual(boundary.errors, []);
});

function sshRegistrations() {
  const allow = ['src/**'];
  const team = {
    conductor: true,
    roles: [
      { id: 'orchestrator', kind: 'lead', enabled: true },
      { id: 'backend', kind: 'author', enabled: true, definition: { access: 'scoped' } },
      { id: 'frontend', kind: 'author', enabled: true, definition: { access: 'scoped' } },
      { id: 'reviewer', kind: 'reviewer', enabled: true, definition: { access: 'read' } },
    ],
    effective: {
      orchestrator: { model: 'claude-opus-5-5', effort: 'high' },
      backend: { model: 'gpt-5.4', effort: 'high' },
      frontend: { model: 'agy:gemini-2.5-pro', effort: 'high' },
      reviewer: { model: 'claude-sonnet-5-5', effort: 'low' },
    },
  };
  const makeRemote = (overrides = {}, callOverrides = {}) => {
    let clock = 0;
    const project = { id: 'p', kind: 'ssh', path: '/srv/project' };
    const connection = { appliedRouting: team }, channel = {};
    const session = { agent: 'claude', nativeStructured: true, remoteConnection: connection };
    const call = {
      dispatch: true, done: false, sourceAgent: 'codex', cwd: '/srv/project', role: '执行', readOnly: false,
      allowDigest: scopeDigest(allow), seat: 'backend', seatSource: 'declared', requested: { model: 'gpt-5.4' },
      ...callOverrides,
    };
    const deps = {
      sessions: new Map([['t', session]]),
      store: { findTerminal: id => id === 't' ? { project } : null },
      routing: { seatsInfo: () => team },
      callsOf: () => ({ byId: id => id === 'dispatch:run-1' ? call : null }),
      wait: async ms => { clock += ms; }, now: () => clock,
    };
    const registration = {
      runId: 'run-1', projectId: 't', agent: 'codex', cwd: '/srv/project', allow, readOnly: false,
      via: { connection, channel }, ...overrides,
    };
    return { deps, registration, connection };
  };

  const remote = (overrides = {}, call = {}) => makeRemote({ agent: 'claude', ...overrides },
    { sourceAgent: 'claude', seat: 'reviewer', requested: { model: 'claude-sonnet-5-5' }, ...call });
  return { makeRemote, remote };
}

test('an SSH run binds only through main\'s broker and each enabled worker adds four slots to the pane limit', async () => {
  const { makeRemote, remote } = sshRegistrations();
  const codex = makeRemote();
  assert.equal((await resolveRemoteRegistration(codex.deps, codex.registration)).refused, 'dispatch.remote_project');
  assert.equal((await resolveRemoteRegistration(codex.deps, { ...codex.registration, purpose: 'room' })).refused, 'dispatch.remote_project');
  const agy = makeRemote({ agent: 'agy' }, { sourceAgent: 'agy', seat: 'frontend', requested: { model: 'agy:gemini-2.5-pro' } });
  assert.equal((await resolveRemoteRegistration(agy.deps, agy.registration)).refused, 'dispatch.remote_project');
  const claude = remote({ readOnly: true }, { readOnly: true });
  const bound = await resolveRemoteRegistration(claude.deps, claude.registration);
  assert.equal(bound.run.roomOnly, undefined);
  assert.equal(bound.run.remote, claude.registration.via.channel);
  assert.deepEqual(bound.limit, { pane: claude.connection, size: 12 });

  // Refusals of a Claude run: ended run, wrong channel, conductor off, off-team, bad scope/cwd.
  const replica = remote({}, { seat: 'reviewer#4' });
  const { run } = await resolveRemoteRegistration(replica.deps, replica.registration);
  assert.deepEqual([run.seat, run.baseSeat, run.readOnly, run.allow], ['reviewer#4', 'reviewer', true, []]);
  const doneRun = remote({}, { done: true });
  assert.equal((await resolveRemoteRegistration(doneRun.deps, doneRun.registration)).refused, 'dispatch.unknown_run');
  assert.equal((await resolveRemoteRegistration(claude.deps, { ...claude.registration, via: { connection: {}, channel: {} } })).refused, 'dispatch.session_mismatch');
  assert.equal((await resolveRemoteRegistration(claude.deps, { ...claude.registration, allow: ['other/**'] })).refused, 'dispatch.control_unbound');
  assert.equal((await resolveRemoteRegistration(claude.deps, { ...claude.registration, cwd: '/srv/other' })).refused, 'dispatch.control_unbound');
  for (const call of [{ seat: 'unknown' }, { seatSource: 'inferred' }, { declaredSpelling: 'reviewer/' }, { requested: { model: 'claude-opus-5-5' } },
    { requested: { model: 'claude-sonnet-5-5', effort: 'high' } }]) {
    const { deps, registration } = remote({}, call);
    assert.equal((await resolveRemoteRegistration(deps, registration)).refused, 'dispatch.off_team');
  }
  // The depth is the seat's as well, and a seat that cannot run starts nothing.
  const deep = remote({ readOnly: true }, { readOnly: true, requested: { model: 'claude-sonnet-5-5', effort: 'low' } });
  assert.equal((await resolveRemoteRegistration(deep.deps, deep.registration)).run.seat, 'reviewer');
  const { appliedRouting } = deep.connection;
  deep.connection.appliedRouting = { ...appliedRouting,
    effective: { ...appliedRouting.effective, reviewer: { ...appliedRouting.effective.reviewer, unavailable: 'signed out' } } };
  assert.equal((await resolveRemoteRegistration(deep.deps, deep.registration)).refused, 'dispatch.off_team');
  claude.connection.appliedRouting = { ...claude.connection.appliedRouting, conductor: false };
  assert.equal((await resolveRemoteRegistration(claude.deps, claude.registration)).refused, 'dispatch.conductor_off');
});

test('SSH registration resolves an early signed declaration against the team confirmed during its wait', async t => {
  const { randomUUID } = require('node:crypto');
  const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
  const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
  const { dispatchFrame } = require('../electron/features/agents/dispatch-events.cjs');
  const { connection, deps, registration } = sshRegistrations().remote();
  const { projectId, cwd, allow } = registration, sessionKey = 'synthetic-key';
  const session = Object.assign(deps.sessions.get(projectId), { terminalId: projectId, sessionKey });
  const calls = new AgentCalls({ local: false, roles: () => connection.appliedRouting.roles });
  deps.callsOf = () => calls;
  const intake = createDispatchIntake({ ...deps, broadcast() {}, rememberClaudeSource() {}, send() {} });
  t.after(() => { intake.disposeDispatchInbox(); calls.dispose(); });
  const inbox = intake.bindDispatchInbox(session, deps.store.findTerminal(projectId).project);
  const team = connection.appliedRouting, requested = { ...team.effective.reviewer, fast: false };
  team.roles.find(role => role.id === 'frontend').enabled = false;
  team.roles.push({ id: 'developer', kind: 'author', enabled: true, definition: { access: 'scoped' } },
    { id: 'security', kind: 'author', enabled: true, definition: { access: 'read' } });
  Object.assign(team.effective, { backend: requested, developer: requested, security: requested });
  const effective = { frontend: requested, developer: requested }, receipt = Promise.withResolvers();
  const roles = team.roles.map(role => ({ ...role, enabled: role.kind === 'lead' || Object.hasOwn(effective, role.id) }));
  Object.assign(connection, { connected: true, onExit() {}, request: () => receipt.promise });
  const applying = refreshRemoteRouting(connection, { conductor: true, seatsMap: effective }, { ...team, roles, effective },
    { bound: () => true, changed() {}, failed: assert.fail });
  const declare = async (seat, readOnly = false) => {
    const id = randomUUID();
    const frame = dispatchFrame({ type: 'dispatch-declared', id, seat, helperPid: process.pid, agent: 'claude', role: '执行', title: 'Task',
      cwd, worktree: cwd, requested, source: 'dispatch', at: Date.now(), readOnly, allowDigest: scopeDigest(allow) }, { projectId, sessionKey, seq: 1 });
    assert.equal((await inbox.accept(frame)).accepted, true);
    return { ...registration, runId: id };
  };
  const enabled = await declare('frontend'), disabled = await declare('backend'), specialty = await declare('developer/backend');
  const review = await declare('developer/reviewer'), replica = await declare('developer/security#2'), explicit = await declare('developer/backend', true);
  const promoted = await declare('developer/frontend'), unknown = await declare('developer/unknown');
  assert.equal(calls.byId(`dispatch:${enabled.runId}`).offTeam, true);
  deps.wait = async () => { receipt.resolve(); await applying; };
  const { run } = await resolveRemoteRegistration(deps, enabled);
  assert.deepEqual([run?.seat, run?.readOnly], ['frontend', false]);
  assert.equal((await resolveRemoteRegistration(deps, disabled)).refused, 'dispatch.off_team');
  assert.equal((await resolveRemoteRegistration(deps, promoted)).run?.seat, 'frontend');
  const fallback = (await resolveRemoteRegistration(deps, specialty)).run;
  assert.deepEqual([fallback.seat, fallback.readOnly, fallback.allow], ['developer', false, allow]);
  for (const [declaration, seat] of [[review, 'developer'], [replica, 'developer/security#2'], [explicit, 'developer']]) {
    const { run } = await resolveRemoteRegistration(deps, declaration);
    assert.deepEqual([run.seat, run.baseSeat ?? run.seat, run.readOnly, run.allow], [seat, 'developer', true, []]);
  }
  assert.equal((await resolveRemoteRegistration(deps, unknown)).refused, 'dispatch.off_team');
});

test('SSH registration waits for the applied model and mode, then refuses the old model', async () => {
  const requested = { model: 'claude-opus-5-5' };
  const { connection, deps, registration } = sshRegistrations().remote({}, { requested });
  connection.appliedRouting = { ...connection.appliedRouting, conductor: false };
  const effective = { reviewer: { ...requested } }, receipt = Promise.withResolvers();
  Object.assign(connection, { connected: true, request: () => receipt.promise });
  const applying = refreshRemoteRouting(connection, { conductor: true, seatsMap: effective }, { ...connection.appliedRouting, effective },
    { bound: () => true, changed() {}, failed: assert.fail });
  deps.wait = async () => { receipt.resolve(); await applying; };
  assert.equal((await resolveRemoteRegistration(deps, registration)).run?.seat, 'reviewer');
  requested.model = 'claude-sonnet-5-5';
  assert.equal((await resolveRemoteRegistration(deps, registration)).refused, 'dispatch.off_team');
});

test('SSH registration never borrows saved seats or admits a stale model after the shared wait expires', async () => {
  const { connection, deps, registration } = sshRegistrations().remote();
  connection.routingPending = {};
  assert.equal((await resolveRemoteRegistration(deps, registration)).refused, 'dispatch.control_unbound');
  assert.equal(deps.now(), 1500);
  delete connection.routingPending;
  delete connection.appliedRouting;
  assert.equal((await resolveRemoteRegistration(deps, registration)).refused, 'dispatch.control_unbound');
});

test('a local registration binds the whole run, never a room-only one', async t => {
  const f = fixture(t);
  const bound = await resolveRegistration(f.deps, { ...f.registration, purpose: 'room' });
  assert.equal(bound.run.roomOnly, undefined);
  assert.equal(bound.run.local, true);
});
