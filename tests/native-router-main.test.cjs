const { createPublicState, terminalUsage } = require('../electron/app/public-state.cjs');
const { registerCallFile, registerAppTerminal } = require('../electron/app/application-ipc.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { queryOptions } = require('../electron/features/claude-sdk/query.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');

test('Claude lead MCP argv config contains only the role server environment', t => {
  const { randomUUID } = require('node:crypto'), abort = new AbortController(), cwd = __dirname;
  t.after(() => abort.abort());
  const host = createHostInputs({ findProject: () => ({ id: 'p', kind: 'local', path: cwd }), sessions: new Map(), nativeSpecs: new Map(), randomUUID,
    store: { findTerminal: () => ({ record: {} }) }, runtimeDir: cwd, integrationDir: cwd, writeBootstrap() {}, handoffFile() {}, startupNote: () => '',
    nativeEnvironment: bootstrap => ({ AGENTRIX_BOOTSTRAP: bootstrap, CODEX_HOME: 'test-home', FAKE_ACCESS_TOKEN: 's'.repeat(33000) }) });
  const spec = host.nativeSpec('t', 'claude', false);
  const options = queryOptions(spec, { key: 'synthetic-key', executable: process.execPath, abort, policy: () => ({ behavior: 'allow' }) });
  const { env } = options.mcpServers.agentrix;
  assert.deepEqual(env, { AGENTRIX_BOOTSTRAP: spec.bootstrapFile, CODEX_HOME: 'test-home', ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(options.env.FAKE_ACCESS_TOKEN.length, 33000);
  assert.equal(options.env.ANTHROPIC_API_KEY, 'synthetic-key');
  assert.ok(JSON.stringify(options.mcpServers).length < 1000);
});

test('callFile IPC requires the app sender and unwraps the bound local call result in preload', async () => {
  const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
  const handlers = new Map(), files = [], sessions = new Map();
  const webContents = { mainFrame: { url: 'agentrix://app/index.html' } }, sender = { sender: webContents, senderFrame: webContents.mainFrame };
  const { handle } = createIpcAdapter({ ipcMain: { handle: (name, fn) => handlers.set(name, fn) }, getWindow: () => ({ webContents }), t: text => text });
  registerCallFile({
    handle, sessions, store: { findTerminal: id => id === 'local' || id === 'ssh' ? { project: { kind: id } } : null },
    AgentCalls: { forTerminal: (scope, id) => {
      assert.equal(scope, sessions); assert.equal(id, 'local');
      return { callFile: (callId, kind) => { files.push([callId, kind]); return { ok: true, text: 'brief text', truncated: false }; } };
    } },
  }, handle);
  const run = handlers.get('agents:callFile'), id = 'dispatch:11111111-1111-4111-8111-111111111111';
  await assert.rejects(run({}, 'local', id, 'brief'), /Rejected IPC sender/);
  let bridge;
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api; } },
  ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)(sender, ...args) } });
  assert.deepEqual(await bridge.callFile('local', id, 'brief'), { ok: true, text: 'brief text', truncated: false });
  for (const terminalId of ['ssh', 'gone']) assert.equal((await bridge.callFile(terminalId, id, 'log')).code, 'unavailable');
  assert.equal((await bridge.callFile(null, id, 'log')).code, 'refused');
  assert.deepEqual(files, [[id, 'brief']]);
});
function host() {
  const queued = [];
  const terminal = { nativeStructured: true, nativeRuntimeSessionId: 'runtime', promptQueue: { enqueue: text => queued.push(text), start() {} }, completionWork: { begin() {} }, nativeMessages: new Map() };
  const starts = [], activity = [], restored = [], sessions = new Map([['t', terminal]]);
  // A usage update reads the bound runtime's token rate from the router; this host's runtime has no meter.
  const context = { createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage, quitting: false, nativeSpecs: new Map([['t', { agent: 'claude' }]]), sessions, scheduleState() {}, t: text => text,
    nativeSessions: { tokenRate(id, runtimeSessionId) { assert.deepEqual([id, runtimeSessionId], ['t', 'runtime']); return null; } },
    store: { findTerminal: () => ({ project: { id: 'p' } }), expectCompletion: id => starts.push(id), setRestore: (id, patch) => restored.push({ id, patch }) },
    applyActivity: (_project, _session, snapshot) => activity.push(snapshot) };
  vm.createContext(context);
  context.structuredEvent = createShellEvents(context).structuredEvent;
  return { ...context, starts, activity, restored, terminal, queued };
}
test('G2 real main structured events populate the same terminal agentUsage fields without a terminal meter', () => {
  const main = host();
  main.structuredEvent('t', event('turn.started', { origin: 'user', clientMessageId: 'usage' }));
  main.structuredEvent('t', event('usage.updated', { input: 100, cachedInput: 20, cacheWrite: 10, output: 5, reasoning: null,
    contextWindow: 234567, contextTokens: 88, costUsdMicros: 3000, costEstimated: true,
    round: { input: 50, cachedInput: 2, cacheWrite: 3, output: 4, reasoning: null } }));
  const s = main.sessions.get('t');
  // The usage main builds for the row, then the agentUsage field it publishes from it.
  const usage = terminalUsage(s, () => assert.fail('not a terminal fallback'));
  assert.deepEqual(usage.context, { used: 88, window: 234567 }); assert.deepEqual(usage.round, { input: 55, cached: 2, output: 4 });
  assert.deepEqual(usage.total, { input: 130, cached: 20, output: 5 });
  main.structuredEvent('t', event('usage.updated', { input: null, cachedInput: null, cacheWrite: null, output: null, contextWindow: null }));
  assert.equal(s.nativeUsage.snapshot().context, null, 'no hard-coded window');
});
const event = (type, payload, replay = false) => ({ type, payload, replay, runtimeSessionId: 'runtime', providerSessionId: 'provider', turnId: 'turn', receivedAtMs: 1 });

test('N8 an outdated Claude upgrade notice survives terminal fallback without a replay notification', () => {
  const main = host(), message = 'Claude Code 版本过低，请升级到 2.1.317 或更高';
  main.structuredEvent('t', event('error', { code: 'native_cli_outdated', message }, true));
  assert.equal(main.store.warning, undefined);
  main.structuredEvent('t', event('error', { code: 'native_cli_outdated', message }));
  main.structuredEvent('t', event('session.state', { state: 'stopped', reason: 'native_cli_required' }));
  assert.equal(main.store.warning, message);
});

test('an automatic or joined Claude restore delivers the locator upgrade warning and the final failure', async t => {
  const { createRouter } = require('../electron/features/native-session/router.cjs');
  const { createClaudeSession } = require('../electron/features/claude-sdk/session.cjs');
  const { resolveClaudeExecutable } = require('../electron/features/claude-sdk/executable.cjs');
  for (const windowFirst of [false, true]) {
    const main = host(), events = [];
    const locator = { locate: () => ({ reason: 'too_old', version: '2.1.0' }) };
    const claude = { facts: () => [], create(spec, emit) {
      main.terminal.nativeRuntimeSessionId = spec.runtimeSessionId;
      return createClaudeSession(spec, emit, { resolveExecutable: () => resolveClaudeExecutable({ locator }),
        loadSdk: async () => ({}), usage: {}, credentials: { read: () => null } });
    } };
    const router = createRouter({ settings: { get: () => ({}) }, claude,
      resolveSpec: terminalId => ({ terminalId, owner: 'gui', projectId: 'p', providerSessionId: 'saved' }),
      emit(event) { events.push(event.payload.state || event.payload.code); main.structuredEvent('t', event); } });
    t.after(() => router.close());
    const open = restoring => router.start('t', { agent: 'claude', resume: true, restoring, join: !restoring });
    const calls = windowFirst ? [open(false), open(true)] : [open(true)];
    await Promise.all(calls.map(call => assert.rejects(call, /版本过低/)));
    assert.deepEqual(events, ['starting', 'native_cli_outdated', 'failed']);
    assert.match(main.store.warning, /版本过低/);
  }
});

test('fallback recovery drafts never enter the native sent-message queue', () => {
  const main = host();
  main.structuredEvent('t', event('item.upsert', { kind: 'user-message', content: { text: 'unsent draft', clientMessageId: 'draft', unsent: true } }));
  assert.deepEqual(main.queued, []); assert.equal(main.terminal.nativeMessages.size, 0);
  main.structuredEvent('t', event('item.upsert', { kind: 'user-message', content: { text: 'actually sent', clientMessageId: 'sent' } }));
  assert.deepEqual(main.queued, ['actually sent']); assert.equal(main.terminal.nativeMessages.get('sent'), 'actually sent');
});
test('a message of pictures alone leaves the line once it is taken up, whether the CLI echoes it before or after that', () => {
  const { PromptQueue } = require('../electron/prompt-queue.cjs');
  const images = ['data:image/png;base64,AA=='], rows = main => main.terminal.promptQueue.list().map(prompt => [prompt.summary, prompt.state]);
  for (const echoedFirst of [true, false]) {
    const main = host();
    Object.assign(main.terminal, { promptQueue: new PromptQueue(() => {}, { now: () => 1 }), completionWork: { begin() {}, notifications: new Set() } });
    main.structuredEvent('t', event('input.receipt', { clientMessageId: 'm', status: 'queued' }));
    main.structuredEvent('t', event('item.upsert', { kind: 'user-message', content: { text: '', clientMessageId: 'm', images } }));
    assert.deepEqual(rows(main), [['（图片）', 'queued']], 'it waits in line from its sending, as a message of words does');
    // The CLI's own record of the message names it by its picture mark, and arrives on either side of the receipt.
    const echo = event('item.upsert', { kind: 'user-message', content: { text: '[Image #1]', clientMessageId: 'm', images } });
    if (echoedFirst) main.structuredEvent('t', echo);
    main.structuredEvent('t', event('input.receipt', { clientMessageId: 'm', status: 'consumed' }));
    if (!echoedFirst) main.structuredEvent('t', echo);
    assert.deepEqual(rows(main), [['（图片）', 'working']]);
    main.terminal.promptQueue.finish(2);
    assert.deepEqual(rows(main), [], 'the finished round leaves nothing waiting');
  }
});
test('native main arms completion only for an explicit user turn and ignores replay and idle updates', () => {
  const main = host();
  main.structuredEvent('t', event('turn.started', { origin: 'resume', clientMessageId: null }));
  main.structuredEvent('t', event('turn.started', { origin: 'automatic', clientMessageId: null }));
  main.structuredEvent('t', event('turn.started', { origin: 'user', clientMessageId: 'm' }, true));
  main.structuredEvent('t', event('session.state', { state: 'idle', reason: null }));
  assert.equal(main.starts.length, 0);
  main.structuredEvent('t', event('turn.started', { origin: 'user', clientMessageId: 'm' }));
  main.structuredEvent('t', event('usage.updated', { input: 10 }));
  main.structuredEvent('t', event('turn.completed', { status: 'completed', error: null }));
  assert.equal(main.starts.length, 1); assert.equal(main.activity.at(-1).state, 'complete');
});
test('native stop preserves resume identity while marking its saved launch inactive', () => {
  const main = host(); main.structuredEvent('t', event('session.state', { state: 'stopped', reason: null }));
  assert.equal(main.terminal.cliActive, false); assert.equal(main.terminal.claudeSessionId, 'provider');
  assert.equal(main.restored[0].patch.codex, false); assert.equal(main.restored[0].patch.threadId, undefined);
});
test('late native shutdown events cannot recreate a disposed host session', () => {
  const main = host(); main.sessions.delete('t');
  main.structuredEvent('t', event('session.state', { state: 'stopping', reason: null }));
  main.structuredEvent('t', event('session.state', { state: 'stopped', reason: null }));
  assert.equal(main.sessions.size, 0);
});

// The router's readHistory runs in main's module scope: here it sees only what that scope really declares (findProject, folderOf),
// so a name that lives inside another function fails as it would in the app.
function historyReader({ project, spec, restore = {} }) {
  const folders = [], lookups = [];
  const context = { nativeSpecs: new Map(spec ? [['t', spec]] : []), randomUUID: () => 'fixture', t: text => text,
    ...require('../electron/features/cli-adapters/registry.cjs'),
    store: { findTerminal: id => id === 't' ? { project, record: { restore } } : null },
    folderHistory: async folder => { folders.push(folder); return { claude: { id: 'claude-latest' }, codex: null }; },
    codexFactory: { history: async lookup => { lookups.push(lookup); return { id: 'codex-latest' }; } } };
  vm.createContext(context);
  Object.assign(context, createPublicState(context));
  const { readHistory } = createNativeHost(context).nativeRouterOptions(null, null, context.codexFactory);
  return { read: readHistory, folders, lookups };
}

test('eligible SSH quota reads use the connected project channel before a native conversation starts', async () => {
  const project = { id: 'p', kind: 'ssh' }, remote = { closed: false };
  let eligible = false, reads = 0, current = remote;
  const context = { store: { projects: [project] }, liveHost: () => null,
    projectAccounts: { eligible: (candidate, agent) => candidate === project && agent === 'agy' && eligible },
    remoteFor: id => { assert.equal(id, project.id); return current; } };
  const { remoteLimits } = createNativeHost(context).nativeRouterOptions();
  const load = async channel => { assert.equal(channel, remote); ++reads; return { limitsById: {} }; };
  assert.equal(await remoteLimits(project.id, 'agy', load), undefined);
  assert.equal(reads, 0);
  eligible = true;
  assert.deepEqual(await remoteLimits(project.id, 'agy', load), { limitsById: {} });
  assert.equal(await remoteLimits(project.id, 'agy', async () => { current = { closed: false }; return {}; }), null);
});
test('a local Claude native session reads its folder history: the restored cwd, else the project folder', async () => {
  const project = { kind: 'local', id: 'p', path: '/project' };
  for (const [spec, restore, folder] of [[{ agent: 'claude' }, { cwd: '/project/restored' }, '/project/restored'], [{ agent: 'claude' }, {}, '/project'], [null, {}, '/project']]) {
    const main = historyReader({ project, spec, restore });
    assert.equal((await main.read('t')).claude.id, 'claude-latest');
    assert.deepEqual(main.folders, [folder]); assert.deepEqual(main.lookups, []);
  }
});
test('local Codex and every SSH native session read history through the app-server, never the folder', async () => {
  for (const [kind, agent] of [['local', 'codex'], ['ssh', 'codex'], ['ssh', 'claude']]) {
    const main = historyReader({ project: { kind, id: 'p', path: '/project' }, spec: { agent, cwd: '/project/sub' }, restore: { cwd: '/previous' } });
    const history = await main.read('t');
    assert.equal(history.claude, null); assert.equal(history.codex.id, 'codex-latest');
    assert.deepEqual(main.folders, []); assert.equal(main.lookups.length, 1);
    assert.deepEqual([main.lookups[0].kind, main.lookups[0].cwd, main.lookups[0].terminalId], [kind, '/project/sub', 't']);
  }
});

// 1.4.0-beta.2: codex typed in a new terminal hands it to a native session, and the raw view it leaves reports its focus
// going (ConPTY turns focus reports on) to a host that has no PTY and no prompt tracker: the toast read "Cannot read
// properties of undefined (reading 'write')". Main's own host record, terminal wiring and IPC adapter run here.
test('the raw view a native session replaced reaches no PTY: its replies are dropped and its keys refused, before and after the host exists', () => {
  const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs'), { createIpcAdapter } = require('../electron/shared/ipc.cjs');
  const sessions = new Map(), nativeSpecs = new Map([['t', { agent: 'codex', sessionId: 'native', sessionKey: 'key', env: {} }]]);
  let wiring;
  const context = { sessions, nativeSpecs, quitting: false, scheduleState() {}, bindDispatchInbox() {}, t: text => text, nativeSessions: {},
    store: { findTerminal: () => ({ project: { id: 'p' } }) }, registerTerminalIpc: value => { wiring = value; },
    claudeConfigDir: require('../electron/claude-sessions.cjs').claudeConfigDir, writeFileAtomic: require('../electron/atomic-write.cjs').writeFileAtomic,
    createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage,
    PromptQueue: require('../electron/prompt-queue.cjs').PromptQueue, CompletionWork: require('../electron/completion-work.cjs').CompletionWork,
    ActionLog: require('../electron/agent-actions.cjs').ActionLog, ConversationLog: require('../electron/conversation.cjs').ConversationLog };
  for (const name of ['handle', 'listen', 'findProject', 'startTerminal', 'confirmTerminalClose', 'disposeTerminal', 'broadcast', 'applyActivity', 'pollAfterSubmission', 'send']) context[name] = () => assert.fail(name);
  vm.createContext(context);
  context.structuredEvent = createShellEvents(context).structuredEvent;
  registerAppTerminal(context, context);
  const reports = [], listeners = new Map(), webContents = { mainFrame: { url: 'agentrix://app/index.html' } };
  registerTerminalIpc({ ...wiring, ...createIpcAdapter({ ipcMain: { handle() {}, on: (name, run) => listeners.set(name, run) },
    getWindow: () => ({ webContents }), t: text => text, report: error => reports.push(String(error?.message || error)) }) });
  let bridge;
  loadPreload('electron/preload.cjs', { contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api; } },
    ipcRenderer: { send: (name, ...args) => listeners.get(name)({ sender: webContents, senderFrame: webContents.mainFrame }, ...args) } });
  const write = calls => {
    reports.length = 0;
    for (const args of calls) bridge.writeTerminal('t', ...args);
    return [...reports];
  };
  const passed = [], own = listeners.get('terminal:write');
  listeners.set('terminal:write', (_event, ...args) => passed.push(args));
  bridge.writeTerminal('t', 'spoken', undefined, 'old', 7);
  assert.deepEqual(passed, [['t', 'spoken', undefined, 'old', 7]], 'a paste keeps its number on the way to main');
  listeners.set('terminal:write', own);
  const old = data => [data, undefined, 'old'];
  const replies = [['\x1b[O'], ['\x1b[I'], ['\x1b[1;1R'], ['\x1b[?1;2c'], old('\x1b[O'), old('\x1b[I'), ['\x1b[1;1R', { sessionId: 'old', viewId: 'v', seq: 1 }]];
  const keys = [['codex'], ['\r'], ['sign-in code'], old('old-view\r'), old('\x1b[200~paste\x1b[201~'), old('\x1b[13;2u'), old('\x1b[1;5R'), ['key', undefined, 'native']];
  const refused = keys.map(() => '请使用原生会话输入框。');
  // The native start has disposed the PTY and its host is not reported yet.
  assert.deepEqual(write(replies), []); assert.deepEqual(write(keys), refused);
  context.structuredEvent('t', event('session.state', { state: 'starting' }));
  assert.equal(sessions.get('t').nativeStructured, true);
  assert.deepEqual(write(replies), [], 'protocol replies of the replaced terminal have no PTY to reach');
  assert.deepEqual(write(keys), refused, 'keys typed into the replaced terminal are refused with a reason');
});
