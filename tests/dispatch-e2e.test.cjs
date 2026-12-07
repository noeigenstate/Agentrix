const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
require('./fixtures/team-isolation.cjs');
const { test, resources } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { argumentsOf, run, runDetached, startDetached } = require('../integration/dispatch.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { intercept } = require('../integration/shims/intercept.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createDispatchIntake, reportDispatchRefusal } = require('../electron/features/agents/dispatch-intake.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { resolveRegistration } = require('../electron/features/agents/dispatch-registration.cjs');
const { locateTeam } = require('../electron/features/team/team-locate.cjs');
const { sameDirectory } = require('../electron/session-files.cjs');
const { teamAt } = require('../electron/features/team/team.cjs');
const { RunInbox } = require('../electron/features/team/inbox.cjs');
const { DetachedRuns, DispatchOutbox } = require('../integration/dispatch-outbox.cjs');
const { writeBootstrap } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { DashboardRecords } = require('../electron/features/dashboard/records.cjs');
const { dispatchDirectory } = require('../electron/features/agents/dispatch-events.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { answeringBroker } = require('./fixtures/claude-broker.cjs');

test('the first confirmed role notice survives restart until its conversation acknowledges it', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-role-notice-'));
  const calls = new AgentCalls({ local: false });
  t.after(() => calls.dispose());
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'workspace.json');
  let store = new WorkspaceStore(file);
  const first = store.add(fs.mkdtempSync(path.join(folder, 'first-'))).project;
  const second = store.add(fs.mkdtempSync(path.join(folder, 'second-'))).project;
  const intake = () => createDispatchIntake({ store, broadcast() {}, rememberClaudeSource() {},
    callsOf: () => calls });
  const start = (host, project, terminalId = project.id, extra = {}) => {
    const session = { terminalId, sessionKey: 'fixture-key' };
    return host.acceptDispatchEvent(session, project, { type: 'dispatch-start', id: randomUUID(), projectId: terminalId,
      sessionKey: session.sessionKey, agent: 'codex', role: '执行', title: 'Check', cwd: folder, brief: 'brief.md',
      out: 'answer.md', model: 'gpt-6.2-sol', effort: 'low', fast: false, sessionId: 'role-session', startedAt: 1, ...extra });
  };
  const host = intake(), terminalId = store.addTerminal(first.id);
  start(host, first, terminalId, { sessionKey: 'wrong-key' });
  start(host, first, terminalId, { unconfirmed: true });
  assert.equal(store.pendingRolePermissionsNotice, null);
  start(host, first, terminalId);
  start(host, second);
  const target = { projectId: first.id, terminalId };
  assert.deepEqual(store.pendingRolePermissionsNotice, target);
  assert.equal(store.settings.rolePermissionsNoticeSeen, false);
  store = new WorkspaceStore(file);
  assert.deepEqual(store.pendingRolePermissionsNotice, target, 'refresh or restart still has the original conversation target');
  store.acknowledgeRolePermissionsNotice(second.id);
  store.updateSettings({ rolePermissionsNoticeSeen: true });
  assert.equal(store.settings.rolePermissionsNoticeSeen, false);
  store.acknowledgeRolePermissionsNotice(terminalId);
  store.acknowledgeRolePermissionsNotice(terminalId);
  store = new WorkspaceStore(file);
  assert.equal(store.settings.rolePermissionsNoticeSeen, true);
  start(intake(), second);
  assert.equal(store.pendingRolePermissionsNotice, null);
});

function fakeClaudeWorker(records, finished) {
  const child = Object.assign(new EventEmitter(), { pid: 2147483647, exitCode: null, remote: true,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  child.stdin.once('finish', () => child.stdout.write(records[0] + '\n'));
  void finished.then(() => {
    child.exitCode = 0;
    child.stdout.end(records.slice(1).join('\n') + '\n');
    child.stderr.end();
    child.emit('exit', 0);
    child.emit('close', 0);
  });
  return child;
}

async function terminalRoleEnvironment(bootstrapFile) {
  let mcpEnv;
  await intercept(['claude'], { env: { AGENTRIX_BOOTSTRAP: bootstrapFile, AGENTRIX_DISPATCH_DEPTH: '0' },
    locate: () => 'fake-claude', launch: (_file, [config]) => {
      mcpEnv = JSON.parse(config.slice('--mcp-config='.length)).mcpServers.agentrix.env;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    } });
  return mcpEnv;
}

function mainFixture(t, { native = true, now = Date.now } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-e2e-'));
  const project = { id: 'project', kind: 'local', path: root }, sessions = new Map(), nativeSpecs = new Map(), errors = [], warnings = [];
  let binds = 0;
  const context = vm.createContext({ path, fs, os, process, randomUUID, sameDirectory, sessions, nativeSpecs, quitting: false, errors,
    adapterOf: require('../electron/features/cli-adapters/registry.cjs').adapterOf,
    now, Date: class extends Date { static now() { return now(); } },
    AgentCalls: class extends AgentCalls { constructor(options) { super({ ...options, now }); } },
    store: { projects: [project], findTerminal: () => ({ project, record: { restore: {} } }), setRestore() {} },
    findProject: () => project, runtimeDir: root, integrationDir: path.join(__dirname, '../integration'), eventServer: null, controlAddress: null,
    startupNote: () => '', READING_NOTE: '', handoffFile: () => '', nativeEnvironment: () => ({}),
    writeBootstrap: ({ file, ...value }) => fs.writeFileSync(file, JSON.stringify(value)),
    removeBootstrap: require('../electron/features/terminal-events/bootstrap-file.cjs').removeBootstrap,
    scheduleState() {}, broadcast() {}, send() {}, report: value => errors.push(String(value?.message || value)),
    dispatchRefused: value => reportDispatchRefusal(value, { warn: (_message, code, id) => warnings.push({ code, id }) }),
    dashboard: { run() {} }, createNativeUsage: () => ({ apply() {} }), nativeSessions: { forget: async () => {}, tokenRate: () => null },
    PromptQueue: class { reset() {} }, CompletionWork: class { reset() {} }, ActionLog: class {}, ConversationLog: class {},
    readingHistory: { close() {} }, endSkillSession() {}, routing: { endSession() {}, launch: () => null }, stopUsageAccount() {},
    clearTimeout, startupErrors: new Map(), reportHookChannel() {}, acceptShellEvent: () => false,
    claudeConfigDir: () => path.join(root, 'claude'), rememberClaudeSource() {}, require: name => {
      if (name === './features/team/team-locate.cjs') return { locateTeam };
      throw new Error(`Unexpected main dependency: ${name}`);
    } });
  Object.assign(context, createTerminalLifecycle(context), createShellEvents(context), createDispatchIntake(context), { nativeSpec: createHostInputs(context).nativeSpec });
  const bind = context.bindDispatchInbox;
  context.bindDispatchInbox = (...args) => { binds++; return bind(...args); };
  function start(key = 'synthetic-old-key', runtimeSessionId = randomUUID()) {
    const spec = context.nativeSpec('terminal', 'claude', false);
    Object.assign(spec, { sessionKey: key, controlCapability: 'synthetic-capability' });
    context.structuredEvent('terminal', { type: 'session.state', runtimeSessionId, transport: 'claude-sdk', payload: { state: 'starting' } });
    const session = sessions.get('terminal'); session.nativeStructured = native;
    return session;
  }
  const session = start();
  const handlers = new Map();
  registerTerminalIpc({ handle: (name, fn) => handlers.set(name, fn), listen() {}, confirmTerminalClose: async () => true,
    forgetRestorePlan() {}, disposeTerminal: context.disposeTerminal, startTerminal: () => start('synthetic-new-key') });
  t.after(async () => { context.disposeDispatchInbox(); await session.calls?.dispatchReplay?.(); for (const value of sessions.values()) value.calls?.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, project, context, session, sessions, start, errors, warnings, binds: () => binds,
    restart: () => handlers.get('terminal:restart')('terminal') };
}
const declaration = (id, cwd) => ({ type: 'dispatch-declared', id, helperPid: process.pid, agent: 'claude', role: '审查', title: 'Synthetic dispatch',
  cwd, worktree: cwd, requested: { model: 'synthetic-model', effort: 'high', fast: false }, source: 'dispatch', resumed: true, at: 1000 });

test('unsafe allow globs fail at argument parsing before admission or launch', () => {
  const base = ['claude', '--role', 'review', '--title', 'Synthetic scope', '--model', 'synthetic-model', '--effort', 'high', '--permission', 'plan',
    '--cwd', os.tmpdir(), '--brief', 'brief.md', '--out', 'out.md'];
  for (const glob of ['../escape/**', 'src/../outside', '..', '/absolute/**', 'C:/absolute/**', 'C:relative/**', './C:/absolute/**', '.\\.\\C:\\absolute\\**', '\\\\host\\share\\**', '~/**']) {
    assert.throws(() => argumentsOf([...base, '--allow', glob]), /--allow.*relative.*\.\./, glob);
  }
  assert.deepEqual(argumentsOf([...base, '--allow', './src/**/*.cjs']).allow, ['src/**/*.cjs']);
});

test('main binds delivery before launch and publishes the fifteen-second starting notice without a worker start', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = mainFixture(t, { now: () => 1000 });
  assert.equal(f.binds(), 1, 'starting the host must bind its inbox before a helper can launch');
  f.session.calls.local = false;
  const inbox = f.context.bindDispatchInbox(f.session, f.project), id = randomUUID();
  const outbox = new DispatchOutbox({ directory: dispatchDirectory(f.session.bootstrapFile), id, projectId: 'terminal', sessionKey: f.session.sessionKey });
  const frame = outbox.append(declaration(id, f.root)); f.context.onEvent({ ...frame, sessionKey: f.session.sessionKey });
  await inbox.work;
  t.mock.timers.tick(14999); assert.equal(f.session.calls.snapshot()[0].items[0].notice, undefined);
  t.mock.timers.tick(1);
  const item = f.session.calls.snapshot()[0].items[0];
  assert.equal(item.state, 'starting'); assert.equal(item.notice, 'unconfirmed'); assert.equal(item.resumed, true);
});

test('main preserves the admitted row and inbox across host restart and reports a forged late event by code', async t => {
  const f = mainFixture(t, { now: () => 1000 }), calls = f.context.callsOf(f.session, f.project);
  calls.local = false;
  const inbox = f.context.bindDispatchInbox(f.session, f.project), id = randomUUID();
  const outbox = new DispatchOutbox({ directory: dispatchDirectory(f.session.bootstrapFile), id, projectId: 'terminal', sessionKey: f.session.sessionKey });
  f.context.onEvent({ ...outbox.append(declaration(id, f.root)), sessionKey: f.session.sessionKey }); await inbox.work;
  assert.equal(await f.restart(), true);
  const restarted = f.sessions.get('terminal');
  assert.equal(restarted.bootstrapFile, f.session.bootstrapFile, 'the outbox directory follows the terminal across hosts');
  assert.equal(restarted.calls, calls, 'a terminal restart retains its live worker rows');
  assert.equal(f.context.bindDispatchInbox(restarted, f.project), inbox); await inbox.work;
  const frame = outbox.append({ type: 'dispatch-start', id, agent: 'claude', role: '审查', title: 'Synthetic dispatch', cwd: f.root,
    brief: '/brief', out: '/out', model: 'synthetic-model', effort: 'high', fast: false, sessionId: 'synthetic-child', startedAt: 1001 });
  f.context.onEvent({ ...frame, sessionKey: 'synthetic-old-key' }); await inbox.work;
  assert.equal(calls.snapshot()[0].items[0].state, 'running');
  f.context.onEvent({ ...frame, seq: 3, mac: '0'.repeat(64), sessionKey: 'synthetic-old-key' }); await inbox.work;
  f.context.onEvent({ ...frame, seq: 3, mac: '0'.repeat(64), sessionKey: 'synthetic-old-key' }); await inbox.work;
  assert.deepEqual(f.errors, []);
  assert.deepEqual(f.warnings, [{ code: 'dispatch.invalid_event', id }]);
  f.context.disposeTerminal('terminal', { preserveNative: true, preserveCalls: true });
  // Removal must also release a tracker when a replacement host has not been created.
  f.context.disposeTerminal('terminal', { preserveNative: true });
  assert.equal(inbox.disposed, true);
  assert.equal(AgentCalls.forTerminal(f.sessions, 'terminal'), null);
  assert.equal(calls.calls.size, 0);
});

async function endedSession(t, ending) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = mainFixture(t, { now: () => 1000 }), calls = f.session.calls, polled = [];
  calls.readModels = async folder => { polled.push(folder); };
  calls.setFolder(path.join(f.root, 'old-subagents'));
  calls.apply({ type: 'assistant', timestamp: new Date(1000).toISOString(), message: { content: [
    { type: 'tool_use', id: 'old-child', name: 'Agent', input: { prompt: 'Synthetic child', subagent_type: 'Explore' } },
  ] } });
  calls.backgroundRecord({ type: 'assistant', timestamp: new Date(1000).toISOString(), message: { content: [
    { type: 'tool_use', id: 'old-shell', name: 'Bash', input: { command: 'synthetic command', run_in_background: true } },
  ] } });
  const id = randomUUID(); calls.dispatch(declaration(id, f.root));
  assert.equal(calls.calls.size, 2); assert.equal(calls.usage(null).background.length, 1);
  Object.assign(f.context, { id: 'terminal', s: f.session, project: f.project, sessionId: f.session.sessionId,
    terminal: f.session.terminal, bootstrapFile: f.session.bootstrapFile, skillNoteFile: null, flush() {}, restorePlans: new Map(), acceptShellEvent: () => true });
  if (ending === 'handoff') f.context.disposeTerminal('terminal', { preserveCalls: true });
  else if (ending === 'cli') {
    f.session.nativeStructured = false;
    f.context.onEvent({ type: 'agent-exited', agent: 'claude', projectId: 'terminal', sessionKey: f.session.sessionKey, exitCode: 0 });
  } else {
    let onExit;
    f.session.terminal = { onData() {}, onExit: callback => { onExit = callback; } };
    Object.assign(f.context, { captureBranch() {}, restorePlans: new Map() });
    f.context.bindTerminalEvents(f.session, f.project, {});
    onExit({ exitCode: 0 });
  }
  assert.deepEqual([...calls.calls.keys()], [id]);
  assert.deepEqual(calls.usage(null)?.background || [], []);
  assert.equal(calls.folder, null);
  t.mock.timers.tick(1000); await calls.work;
  assert.ok(polled.every(folder => folder === null), 'no old subagents folder is polled after exit');
}

test('a preserved-call handoff clears background tasks and sub-agents while retaining only dispatch rows', t => endedSession(t, 'handoff'));

async function registrationOnBoard(deps, registration, refused) {
  if (!refused) return resolveRegistration(deps, registration);
  const team = await deps.locateTeam(registration.cwd), file = path.join(team.board, `${registration.runId}.json`);
  const entry = fs.readFileSync(file);
  fs.rmSync(file);
  // Only registration sees the missing board entry; the helper still owns its final inbox check.
  try { return await resolveRegistration(deps, registration); }
  finally { fs.writeFileSync(file, entry, { flag: 'wx' }); }
}

async function boardRun(t, { refused = false, native = false } = {}) {
  const lifetime = resources(t), f = mainFixture(t, { native });
  assert.equal(f.binds(), 1, 'main must bind the real helper delivery before registration');
  initMemoryTestGit(f.root);
  const events = [], server = await createEventServer(event => { events.push(event); f.context.onEvent(event); });
  lifetime.defer('close event server', () => server.close());
  const control = createDispatchControl({ resolveRun: registration => registrationOnBoard(
    { sessions: f.sessions, store: f.context.store, locateTeam }, registration, refused) });
  const { address } = await control.listen(); lifetime.defer('close control', () => control.close());
  control.onRequest('claude-sdk.run', answeringBroker('Synthetic result'));
  const brief = path.join(f.root, 'brief.md'), out = path.join(f.root, 'out.md');
  fs.writeFileSync(brief, 'Synthetic real-board task');
  fs.writeFileSync(f.session.bootstrapFile, JSON.stringify({ pipeName: server.address, projectId: 'terminal', sessionKey: f.session.sessionKey,
    controlAddress: address, controlCapability: f.session.controlCapability }));
  let stdout = '', launches = 0;
  const code = await run(['claude', '--role', 'review', '--title', 'Synthetic real-board task', '--model', 'synthetic-model', '--effort', 'high',
    '--permission', 'plan', '--cwd', f.root, '--brief', brief, '--out', out], {
    env: { PATH: '', HOME: f.root, USERPROFILE: f.root, CODEX_HOME: path.join(f.root, 'codex'), AGENTRIX_BOOTSTRAP: f.session.bootstrapFile },
    stdout: { write: value => { stdout += value; } },
    launch: () => { launches++; throw new Error('a Claude role must not launch a CLI'); },
  });
  for (let n = 0; !events.some(event => event.type === 'dispatch-end') && n < 200; n++) await new Promise(resolve => setTimeout(resolve, 5));
  await f.context.bindDispatchInbox(f.session, f.project).work;
  return { ...f, code, stdout, launches, events };
}

test('the real helper registers against main on its admitted Git board and delivers one completed row', async t => {
  const f = await boardRun(t);
  assert.equal(f.code, 0, f.stdout); assert.equal(f.launches, 0);
  assert.doesNotMatch(f.stdout, /claude-cli:/);
  assert.equal(f.session.calls.snapshot()[0].items.length, 1);
  assert.equal(f.session.calls.snapshot()[0].items[0].state, 'reviewing');
});

test('the real helper fails a Claude role on a board refusal without launching any CLI', async t => {
  const f = await boardRun(t, { refused: true, native: true });
  assert.equal(f.code, 1); assert.equal(f.launches, 0);
  assert.match(f.stdout, /failed to start .*control_register\/dispatch\.unknown_run/);
  assert.doesNotMatch(f.stdout, /claude-cli:/);
  assert.equal(f.session.calls.snapshot()[0].items[0].failure.reason, 'unconfirmed');
});
