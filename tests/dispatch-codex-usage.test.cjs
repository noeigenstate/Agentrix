const { removeProject } = require('../electron/app/application-ipc.cjs');
const { createUsageHost, createCliChecks } = require('../electron/features/agents/usage-host.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
// A planner in a terminal (no native Codex session) dispatches Codex workers on app-server: the pane's Codex section takes
// their own app-server's account and quota, with the same rules as a native session. Synthetic app-server and events only.
require('./fixtures/team-isolation.cjs');
const { test, resources, codexReadDelayEnv } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const net = require('node:net');
const { EventEmitter, once } = require('node:events');
const { spawn } = require('node:child_process');
const { randomUUID, randomBytes } = require('node:crypto');
const { run } = require('../integration/dispatch.cjs');
const { createEventServer } = require('../electron/events.cjs');
const { createDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { acceptDispatch, dispatchAccount, validDispatch } = require('../electron/features/agents/dispatch-events.cjs');
const { accountScopeId } = require('../electron/features/agents/codex-account-usage.cjs');
const { accountConnection } = require('../electron/features/codex-app-server/account.cjs');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { registerClaudeWorker } = require('../electron/features/native-session/worker.cjs');
const { subscriptionLimits } = require('../electron/features/native-session/usage.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');

const first = { type: 'chatgpt', email: 'first@example.invalid' }, second = { type: 'chatgpt', email: 'second@example.invalid' };
const routing = { model: 'synthetic-model', effort: 'high', fast: null };
const start = id => ({ type: 'dispatch-start', projectId: 't', sessionKey: 'planner-key', id, agent: 'codex', role: '审查', title: 'Synthetic usage',
  ...routing, cwd: '/project', brief: '/brief.md', out: '/out.md', sessionId: randomUUID(), startedAt: 1000 });
const end = id => ({ type: 'dispatch-end', projectId: 't', sessionKey: 'planner-key', id, ...routing, exitCode: 0, reason: 'exit',
  outputTokens: 1, activeMs: 1, endedAt: 2000 });
const report = (id, account, usedPercent, at, limitsById) => ({ type: 'dispatch-account', projectId: 't', sessionKey: 'planner-key', id,
  connection: { kind: 'subscription', observedAt: at, scopeId: accountScopeId(account) },
  limits: { state: 'ready', observedAtMs: at, resetCredits: { availableCount: 2 }, ordinaryUsageAllowed: true, scopeId: 'helper-scope', billingRoute: 'unknown',
    source: 'codex-app-server', limitsById: limitsById || { codex: { primary: { usedPercent, windowDurationMins: 300, resetsAtMs: at + 3600000 } } } } });

// The helper as the planner's terminal runs it, against the synthetic app-server; every event it sends to main, in order.
// With control, main's registration hands the helper main's account key, as for a local project. The key is not this
// process's own, so a helper that did not name the account with it gives another name. Returns the events and the key.
async function dispatchCodex(t, env, { control = true, afterFastTurn, accountReportTimers } = {}) {
  const accountKey = randomBytes(32).toString('hex');
  const lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-usage-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const events = [], observed = new EventEmitter(), switching = Boolean(env.SYNTHETIC_CODEX_NEXT_ACCOUNT);
  const ended = once(observed, 'dispatch-end');
  const firstReport = !afterFastTurn && once(observed, 'initial quota');
  const heldRead = afterFastTurn && once(observed, 'held read');
  const afterSwitch = switching && once(observed, 'new quota');
  const server = await createEventServer(event => {
    events.push(event);
    if (event.type === 'dispatch-end') observed.emit('dispatch-end');
    if (event.type === 'dispatch-account' && event.connection.kind === 'subscription') {
      const percent = event.limits?.limitsById?.codex?.primary?.usedPercent;
      if (percent === 25) observed.emit('initial quota');
      if (percent === 60) observed.emit('new quota');
    }
  });
  lifetime.defer('close events', () => server.close());
  const brief = path.join(root, 'brief.md'), out = path.join(root, 'answer.md'), bootstrap = path.join(root, 'bootstrap.json');
  fs.writeFileSync(brief, 'Synthetic task');
  const binding = { pipeName: server.name.startsWith('agentrix-') ? server.name : server.address, projectId: 't', sessionKey: 'planner-key' };
  if (control) {
    const channel = createDispatchControl({ accountKey, resolveRun: auth => auth.capability === 'synthetic-capability'
      ? { runId: auth.runId, projectId: 't', cwd: root, allow: [], agent: 'codex', readOnly: true, local: true } : null });
    const { address } = await channel.listen(); lifetime.defer('close control', () => channel.close());
    Object.assign(binding, { controlAddress: address, controlCapability: 'synthetic-capability' });
  }
  fs.writeFileSync(bootstrap, JSON.stringify(binding));
  let peer;
  const running = run(['codex', '--role', 'review', '--title', 'Synthetic usage', '--model', 'synthetic-model', '--effort', 'high',
    '--cwd', root, '--brief', brief, '--out', out], {
    env: codexReadDelayEnv({ PATH: '', HOME: root, USERPROFILE: root, CODEX_HOME: root, AGENTRIX_BOOTSTRAP: bootstrap,
      SYNTHETIC_CODEX_MODE: afterFastTurn ? 'quick-usage' : 'account-report', ...env }),
    accountReportTimers,
    stdout: { write() {} },
    resolveExecutable: (_agent, args) => ({ file: process.execPath, args: [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args] }),
    launch: (file, args, options) => {
      peer = lifetime.child(spawn(file, args, { ...options, stdio: [...options.stdio, 'ipc'] }));
      if (afterFastTurn) peer.on('message', ({ heldRead }) => observed.emit('held read', heldRead));
      return peer;
    } });
  async function drivePeer() {
    if (afterFastTurn) return afterFastTurn(lifetime, heldRead, command => peer.send(command));
    await lifetime.wait(firstReport, 'initial dispatch-account report');
    if (switching) {
      peer.send('switch-account');
      await lifetime.wait(afterSwitch, 'updated dispatch-account report');
    }
    peer.send('complete-turn');
  }
  const [code] = await Promise.all([running, drivePeer()]);
  assert.equal(code, 0);
  await lifetime.wait(ended, 'dispatch-end event');
  return { events, accountKey, bootstrap };
}

// main.cjs's own event handler, usage readers and native-session assembly; a planner Claude in a terminal and no Codex
// session. projectAccount is what the project's own account read retained (null: it gave nothing, as reported).
// locate: main's team lookup (default: refuses); giving one also makes the control channel the real one, so a worker's registration
// runs main's own resolver. root is the project's folder. claudeAccount is the app-wide Claude account reading.
async function mainAssembly(t, { kind = 'local', projectAccount = null, locate, root, bootstrapFile, claudeAccount = null } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-dispatch-main-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const forbidden = () => assert.fail('usage read must not start an account poll, CLI session, SDK or network request');
  const project = { id: 'p', kind, path: root }, calls = new AgentCalls(), sent = []; t.after(() => calls.dispose());
  const planner = { terminalId: 't', projectId: 'p', bootstrapFile, sessionKey: 'planner-key', controlCapability: 'synthetic-capability', agent: 'claude', cliActive: true, status: 'codex',
    activitySince: Date.now(), usage: { agent: 'claude', limits: [] } };
  const { adapterOf, legacyRestoreAgent } = require('../electron/features/cli-adapters/registry.cjs');
  const context = { path, structuredClone, sessions: new Map([['t', planner]]), claudeAccounts: { account: claudeAccount },
    codexAccounts: new Proxy({ interval: 30000, entries: new Map(), closeProject() {} }, { get: (target, key) => key in target ? target[key] : forbidden }),
    projectAccounts: { snapshot: id => id === 'p' && projectAccount ? { codex: projectAccount } : null, read: async () => null, close() {} },
    shellPathReady: Promise.resolve(), createTerminalEnvironment: () => ({}), withoutAppImage: value => value, process: { env: {} },
    store: { projects: [project], findTerminal: () => ({ project, record: { restore: {} } }), remove() {} },
    randomUUID, queueMicrotask, wholeThread: require('../electron/terminal-title.cjs').wholeThread,
    app: { getPath: () => directory, isPackaged: false, on() {} }, subscriptionLimits, createNativeSessions, registerClaudeWorker,
    legacyRestoreAgent,
    adapterOf: id => ({ ...adapterOf(id), native: { load: () => id === 'claude'
      ? options => createClaudeRuntime({ ...options, request: forbidden, resolveExecutable: forbidden, inspectCli: forbidden })
      : () => ({ create: forbidden }) } }),
    createSdkLoader: () => forbidden, inspectClaudeExecutable: async () => ({ status: 'ok' }), codexExecutable: async () => 'fixture-codex',
    netRequest: () => forbidden, electronNet: {},
    generatedImages: { render: forbidden, settle: forbidden }, nativeSpec: forbidden, quitting: false, send: (channel, data) => { sent.push([channel, data]); }, scheduleState() {}, t: value => value,
    broadcast() {}, callsOf: () => calls, acceptShellEvent: () => false, rememberClaudeSource() {},
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: forbidden },
    loadTeamLocator: () => ({ locateTeam: locate || forbidden }),
    loadDispatchRegistration: () => require('../electron/features/agents/dispatch-registration.cjs'),
    loadDispatchControl: async () => ({ createDispatchControl: locate ? createDispatchControl : () => ({
      listen: async () => ({ address: 'fixture-control' }), onRequest() {},
    }) }),
  };
  // Main's worker terminals: no terminal lead here starts one.
  context.workerTerminals = null;
  vm.createContext(context);
  context.onEvent = createShellEvents(context).onEvent;
  context.structuredEvent = createShellEvents(context).structuredEvent;
  context.localClaudeMeters = createUsageHost(context).localClaudeMeters;
  const { checkClaude } = createCliChecks({ ...context, claudeLocator: { peek: () => null }, get claudeRuntime() { return context.claudeRuntime; } });
  context.checkClaude = checkClaude;
  defineMain(context, 'acceptDispatchEvent', 'bindDispatchInbox', 'disposeDispatchInbox', 'readNativeConnections', 'liveHost', 'dispatchReading', 'clearDispatchAccount', 'readNativeSubscriptionLimits',
    'readNativeUsageInputs', 'connectionSpec', 'nativeEnvironment', 'localSwitchSessions', 'observeSwitchTerminal', 'retainAgentState', 'prepareSwitchTerminal',
    'retireTerminal', 'activateNative');
  const nativeHost = createNativeHost(context);
  // The workspace's project removal, as main registers it.
  await nativeHost.initializeNativeSessions();
  t.after(() => { context.disposeDispatchInbox(); context.nativeSessions.close(); if (locate) context.dispatchControl.close(); });
  const handlers = new Map(); context.nativeSessions.register((name, handle) => handlers.set(name, handle));
  // The fallback main registers when native sessions failed to start: its usage still has to carry what dispatched workers report.
  const unavailable = new Map(); nativeHost.registerUnavailableNative((name, handle) => unavailable.set(name, handle));
  return { context, removeProject: id => removeProject(context, id), sent,
    sweepDispatch: () => context.bindDispatchInbox(planner, project).sweep(), fallbackUsage: async () => (await unavailable.get('native:usage')('p')).agents.codex,
    fallbackClaude: async () => (await unavailable.get('native:usage')('p')).agents.claude,
    controlAddress: () => context.controlAddress, held: () => new Map(['p'].map(id => [id, context.dispatchReading(id, null, Infinity)]).filter(([, payload]) => payload)),
    usage: async () => { await context.bindDispatchInbox(planner, project).work; return (await handlers.get('native:usage')('p')).agents.codex; } };
}

test('a dispatched Codex worker reports its app-server account and quota between its start and end, and the pane shows them without a native session', async t => {
  const { events, accountKey, bootstrap } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first) });
  const types = events.map(event => event.type), reports = events.filter(event => event.type === 'dispatch-account');
  assert.ok(reports.length > 0, `the helper reported no account: ${types.join(', ')}`);
  assert.ok(types.indexOf('dispatch-account') > types.indexOf('dispatch-start'), 'reports follow the start');
  assert.ok(types.lastIndexOf('dispatch-account') < types.indexOf('dispatch-end'), 'no report follows the end');
  const [sent] = reports;
  assert.equal(sent.connection.kind, 'subscription');
  assert.equal(sent.connection.scopeId, accountScopeId(first, accountKey), 'the worker\'s account has the name main\'s key gives it');
  assert.equal(sent.limits.limitsById.codex.primary.usedPercent, 25);
  assert.ok(!JSON.stringify(events).includes(first.email), 'the account identity never leaves the helper');
  const { context, usage, sweepDispatch } = await mainAssembly(t, { bootstrapFile: bootstrap });
  assert.equal((await usage()).connection.kind, 'unknown', 'without a report the section is 未知, as reported');
  for (const event of events) context.onEvent(event);
  // The pipe can coalesce wakes. The same inbox that runs in main replays the complete signed sequence.
  await sweepDispatch();
  // The pane reads while the worker runs; what it read last stays after the worker ended.
  const codex = await usage();
  assert.equal(context.nativeSessions.has('t'), false, 'no native session is involved');
  assert.equal(codex.connection.kind, 'subscription'); assert.equal(codex.connection.active, false);
  assert.equal(codex.connection.scopeId, accountScopeId(first, accountKey));
  assert.equal(codex.limits.limitsById.codex.primary.usedPercent, null, 'the pane hides the expired percentage until a fresh reading');
  assert.equal(codex.limits.resetCredits.availableCount, 2);
  assert.equal(codex.limits.accountScopeId, accountScopeId(first, accountKey));
  assert.equal(codex.limits.limitsById.codex.primary.resetsAtMs, 100000, 'a reset time already past is kept for the pane to say it waits for an update');
});

test('a worker that signs in to another account reads it again: the next report names the new account', async t => {
  const { events, accountKey } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first), SYNTHETIC_CODEX_NEXT_ACCOUNT: JSON.stringify(second) });
  const reports = events.filter(event => event.type === 'dispatch-account');
  assert.equal(reports[0].connection.scopeId, accountScopeId(first, accountKey));
  assert.equal(reports.at(-1).connection.scopeId, accountScopeId(second, accountKey));
  assert.equal(reports.at(-1).limits.limitsById.codex.primary.usedPercent, 60);
  assert.ok(!reports.some(event => event.connection.scopeId === accountScopeId(first, accountKey) && event.limits?.limitsById.codex?.primary?.usedPercent === 60),
    'the second account\'s quota is never reported for the first');
});

for (const [method, allowReply] of [['account/rateLimits/read', true], ['account/read', true], ['account/read', false]]) {
  test(`a fast Codex turn ends with ${allowReply ? 'the pending' : 'a deadline for an unanswered'} ${method}`, async t => {
    const deadline = Promise.withResolvers(), cleared = [];
    const accountReportTimers = {
      setTimeout(expire, ms) { deadline.resolve({ expire, ms }); return expire; },
      clearTimeout(handle) { cleared.push(handle); },
    };
    const delays = { ...JSON.parse(process.env.SYNTHETIC_CODEX_READ_DELAYS || '{}'), [method]: 'hold' };
    const { events, accountKey } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first), SYNTHETIC_CODEX_READ_DELAYS: JSON.stringify(delays) }, {
      accountReportTimers,
      async afterFastTurn(lifetime, heldRead, send) {
        assert.deepEqual(await lifetime.wait(heldRead, 'held RPC request'), [method]);
        const { expire, ms } = await lifetime.wait(deadline.promise, 'dispatch waiting for an account report after turn completion');
        assert.equal(ms, 2500);
        if (allowReply) send({ reply: method });
        else expire();
      },
    });
    const reports = events.filter(event => event.type === 'dispatch-account');
    assert.equal(events.at(-1).type, 'dispatch-end');
    assert.deepEqual(cleared, [(await deadline.promise).expire]);
    assert.equal(reports.length, allowReply ? 1 : 0);
    if (allowReply) {
      assert.equal(reports[0].connection.kind, 'subscription');
      assert.equal(reports[0].connection.scopeId, accountScopeId(first, accountKey));
      assert.equal(reports[0].limits.limitsById.codex.primary.usedPercent, 25);
    }
  });
}

test('without main\'s account key (no control channel, or an SSH run) the helper names no account', async t => {
  const { events } = await dispatchCodex(t, { SYNTHETIC_CODEX_ACCOUNT: JSON.stringify(first) }, { control: false });
  const reports = events.filter(event => event.type === 'dispatch-account');
  assert.ok(reports.length > 0);
  assert.ok(reports.every(event => event.connection.kind === 'subscription' && event.connection.scopeId === undefined));
  const key = randomBytes(32).toString('hex'), registered = [];
  const channel = createDispatchControl({ accountKey: key,
    resolveRun: auth => ({ runId: auth.runId, projectId: 't', cwd: os.tmpdir(), allow: [], local: auth.capability === 'local' }) });
  const { address } = await channel.listen(); t.after(() => channel.close());
  for (const capability of ['local', 'ssh']) {
    const socket = net.connect(address);
    socket.on('data', data => { registered.push(JSON.parse(data.toString().trim())); socket.destroy(); });
    socket.once('connect', () => socket.write(JSON.stringify({ v: 1, type: 'register', runId: capability, projectId: 't', sessionKey: 'k', capability }) + '\n'));
    await new Promise(resolve => socket.once('close', resolve));
  }
  assert.equal(registered.find(value => value.runId === 'local').accountKey, key);
  assert.equal(registered.find(value => value.runId === 'ssh').accountKey, undefined);
});

test('reports keep the last reading, follow a newer one of the same account and never mix two accounts', async t => {
  const { context, usage } = await mainAssembly(t), at = Date.now(), id = randomUUID();
  context.onEvent(start(id));
  context.onEvent(report(id, first, 40, at - 2000));
  let codex = await usage();
  assert.equal(codex.connection.scopeId, accountScopeId(first)); assert.equal(codex.limits.limitsById.codex.primary.usedPercent, 40);
  assert.equal((await usage()).limits.limitsById.codex.primary.usedPercent, 40, 'the last reading stays when nothing new arrives');
  context.onEvent(report(id, first, 45, at - 1000));
  assert.equal((await usage()).limits.limitsById.codex.primary.usedPercent, 45);
  context.onEvent(report(id, second, 10, at, { other: { secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAtMs: at + 86400000 } } }));
  codex = await usage();
  assert.equal(codex.connection.scopeId, accountScopeId(second));
  assert.deepEqual(Object.keys(codex.limits.limitsById), ['other'], 'the first account\'s windows are not merged into the second\'s');
  assert.equal(codex.limits.accountScopeId, accountScopeId(second));
  context.onEvent(report(id, first, 99, at - 500));
  codex = await usage();
  assert.equal(codex.connection.scopeId, accountScopeId(second), 'an older reading of another account does not replace the newer one');
  assert.equal(codex.limits.limitsById.other.secondary.usedPercent, 10);
});

test('the project\'s own named account stands: another account\'s report never displaces its connection or quota', async t => {
  const at = Date.now(), id = randomUUID();
  const projectAccount = { at: at - 5000, source: 'Codex', limits: [{ minutes: 300, percent: 12, resetsAt: at + 3600000 }], resets: { left: 1 },
    resetQuery: { state: 'ready' }, connection: { kind: 'subscription', active: false, source: 'codex-account-usage account/read', observedAt: at - 5000, scopeId: accountScopeId(first) } };
  const { context, usage } = await mainAssembly(t, { projectAccount });
  context.onEvent(start(id));
  context.onEvent(report(id, second, 90, at));
  for (let n = 0; n < 2; n++) {
    const codex = await usage();
    assert.equal(codex.connection.scopeId, accountScopeId(first), 'the connection does not flip to the reported account');
    assert.equal(codex.limits.accountScopeId, accountScopeId(first));
    assert.equal(codex.limits.limitsById.subscription.primary.usedPercent, 12);
  }
  context.onEvent(report(id, first, 30, at + 1));
  const codex = await usage();
  assert.equal(codex.connection.scopeId, accountScopeId(first));
  assert.equal(codex.limits.limitsById.codex.primary.usedPercent, 30, 'a newer report of the same account follows');
});

test('account reports come from a running Codex call, are bounded, read as stale when old, stay out of SSH projects and go with the project', async t => {
  const at = Date.now(), id = randomUUID(), session = { terminalId: 't', sessionKey: 'planner-key' }, accept = () => true;
  const calls = new AgentCalls(); t.after(() => calls.dispose());
  assert.equal(acceptDispatch(session, report(id, first, 20, at), calls, accept), false, 'an unknown call cannot report');
  calls.dispatch(start(id));
  for (const patch of [{ sessionKey: 'forged' }, { projectId: 'other-terminal' }]) {
    assert.equal(acceptDispatch(session, { ...report(id, first, 20, at), ...patch }, calls, accept), false);
  }
  assert.equal(acceptDispatch(session, report(id, first, 20, at), calls, accept), true);
  const event = report(id, first, 20, at);
  for (const bad of [{ connection: { ...event.connection, kind: 'invented' } }, { connection: { ...event.connection, scopeId: first.email } },
    { connection: { ...event.connection, observedAt: at + 120000 } }, { limits: { ...event.limits, observedAtMs: at + 120000 } },
    { limits: { ...event.limits, limitsById: { codex: { primary: { usedPercent: 101 } } } } }, { limits: { ...event.limits, state: 'loading' } },
    { connection: { kind: 'unknown', observedAt: null }, limits: null }]) {
    assert.equal(dispatchAccount({ ...event, ...bad }), null); assert.equal(validDispatch({ ...event, ...bad }), false);
  }
  const payload = dispatchAccount(event);
  assert.equal(payload.scopeId, `codex-dispatch:${accountScopeId(first)}`); assert.equal(payload.billingRoute, 'subscription');
  assert.equal(payload.accountConnection.scopeId, accountScopeId(first));
  assert.equal(structuredClone(payload).accountConnection, undefined, 'the connection evidence never crosses IPC');
  calls.dispatch(end(id));
  assert.equal(acceptDispatch(session, report(id, first, 20, at), calls, accept), false, 'an ended call no longer reports');

  const { context, usage, held, removeProject } = await mainAssembly(t);
  context.onEvent(start(id));
  context.onEvent(report(id, first, 20, at - 61000));
  const old = await usage();
  assert.equal(old.limits.state, 'stale', 'past two account intervals the report reads as stale');
  assert.equal(old.connection.scopeId, accountScopeId(first), 'and its account still names the connection');
  removeProject('p');
  assert.equal(held().has('p'), false, 'a removed project\'s report goes with it');
  const ssh = await mainAssembly(t, { kind: 'ssh' });
  ssh.context.onEvent(start(id)); ssh.context.onEvent(report(id, first, 20, at));
  assert.equal(ssh.held().size, 0, 'an SSH host\'s account uses its own channel');
  assert.equal((await ssh.usage()).limits, null);
});

test('a native Codex session names its account with main\'s key and carries nothing else of it', () => {
  const connection = accountConnection({ account: first }, 1000), key = randomBytes(32).toString('hex');
  assert.equal(connection.scopeId, accountScopeId(first));
  assert.deepEqual(Object.getOwnPropertyNames(connection).sort(), ['kind', 'observedAt', 'scopeId', 'source']);
  assert.equal(accountConnection({ account: first }, 1000, key).scopeId, accountScopeId(first, key));
  assert.notEqual(accountScopeId(first, key), accountScopeId(first), 'another key gives another name');
  assert.equal(accountConnection({ account: {} }, 1000).scopeId, undefined, 'an account nobody named has no name');
});

test('an accepted account report tells the window which project\'s quota changed; a refused one tells nothing', async t => {
  const { context, sent } = await mainAssembly(t), at = Date.now(), id = randomUUID();
  context.onEvent(report(id, first, 20, at));
  assert.deepEqual(sent, [], 'a call nobody started cannot report, so nothing changed');
  context.onEvent(start(id)); context.onEvent({ ...report(id, first, 20, at), sessionKey: 'forged' });
  assert.deepEqual(sent, [], 'a forged key is not heard');
  context.onEvent(report(id, first, 20, at));
  assert.equal(JSON.stringify(sent), JSON.stringify([['agents:usage-changed', { projectId: 'p' }]]));
});

test('when native sessions are unavailable the usage the pane reads still carries a dispatched Codex worker\'s quota', async t => {
  const { context, fallbackUsage } = await mainAssembly(t), at = Date.now(), id = randomUUID();
  assert.equal((await fallbackUsage()).limits, null, 'before any report there is nothing to show');
  context.onEvent(start(id)); context.onEvent(report(id, first, 35, at, { codex: {
    primary: { usedPercent: 35, windowDurationMins: 300, resetsAtMs: at + 3600000 },
    secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAtMs: at - 1 },
  } }));
  const codex = await fallbackUsage();
  assert.equal(codex.limits.limitsById.codex.primary.usedPercent, 35); assert.equal(codex.limits.accountScopeId, accountScopeId(first));
  assert.equal(codex.limits.limitsById.codex.secondary.usedPercent, null, 'the fallback also hides expired percentages');
});

// Without the native runtime no project's Claude account is read, so the fallback keeps the app-wide reading rather than none.
test('when native sessions are unavailable a project without a Claude terminal still shows the global Claude account quota', async t => {
  const at = Date.now(), claudeAccount = { at, limits: [{ percent: 42, minutes: 300, resetsAt: at + 3600000 }],
    connection: { kind: 'subscription', source: 'Claude Code login', observedAt: at } };
  const { context, fallbackClaude } = await mainAssembly(t, { claudeAccount });
  context.sessions.clear();
  const claude = await fallbackClaude();
  assert.equal(claude.limits.state, 'ready');
  assert.equal(claude.limits.limitsById.subscription.primary.usedPercent, 42);
});

// Main's registration resolver finds the team through the injected locator. Git is a stand-in that answers after `delay`, so a slow
// Git is exactly what the helper's wait sees: the answer is the repository's own .git, as `rev-parse --git-common-dir` gives it.
test('a slow Git lookup does not fail the control registration: the worker is bound and its account is named', async t => {
  const { createTeamLocator } = require('../electron/features/team/team-locate.cjs'), { connectDispatchControl } = require('../electron/features/agents/dispatch-control.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-slow-git-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.git', 'agentrix', 'board'), { recursive: true });
  const asked = [], replies = [];
  for (const delay of [800, 1500]) {
    const id = randomUUID(), execFile = (file, args, options, done) => {
      asked.push([file, ...args]);
      setTimeout(() => { replies.push(id); done(null, '.git\n'); }, delay);
    };
    fs.writeFileSync(path.join(root, '.git', 'agentrix', 'board', `${id}.json`), JSON.stringify({ id, pid: process.pid, title: 'Slow Git', role: '执行', agent: 'codex',
      model: 'synthetic-model', cwd: root, allow: [], startedAt: Date.now() }));
    const { controlAddress } = await mainAssembly(t, { locate: createTeamLocator({ execFile }), root });
    const client = await connectDispatchControl({ address: controlAddress(), runId: id, projectId: 't', sessionKey: 'planner-key', capability: 'synthetic-capability',
      cwd: root, agent: 'codex', allow: [] });
    t.after(() => client.close());
    assert.equal(replies.at(-1), id, 'registration follows the Git reply');
    assert.equal(client.accountKey, require('../electron/features/agents/codex-account-usage.cjs').accountKey, 'main\'s key reaches the worker, so its account has a name');
  }
  assert.ok(asked.length === 2 && asked.every(call => call[0] === 'git' && call.join(' ').includes('rev-parse --git-common-dir')));
});
