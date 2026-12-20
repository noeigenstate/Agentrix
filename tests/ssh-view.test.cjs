const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { SSHAuthServer } = require('../electron/ssh-auth.cjs');
const { RemoteConnection } = require('../electron/remote-connection.cjs');
const { createTerminalLifecycle, restoreTerminals } = require('../electron/app/terminal-lifecycle.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { createSshView } = require('../electron/features/ssh/view.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { settleNativeStart } = require('../electron/features/native-session/host.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { adapters, adapterOf, support } = require('../electron/features/cli-adapters/registry.cjs');
const { acceptShellEvent, InputGate, PromptMarkers } = require('../electron/terminal-input.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { ConversationLog } = require('../electron/conversation.cjs');
const { createSSHFixture } = require('./helpers/ssh-fixture.cjs');
const { remoteFailure } = require('../electron/features/claude-sdk/remote.cjs');

const integrationDir = path.resolve(__dirname, '..', 'integration');
const sshPath = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/OpenSSH/ssh.exe') : 'ssh';
const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const transport = agent => adapterOf(agent).nativePolicy.transport;

async function waitFor(callback, what, timeoutMs = 15000) {
  for (const started = Date.now(); Date.now() - started < timeoutMs; await new Promise(resolve => setTimeout(resolve, 25))) if (await callback()) return;
  throw new Error(`Timed out waiting for ${what}`);
}

// A provider that opens its own channel to the server, as a native SSH session does, and records each conversation it opens.
function provider(agent, pane) {
  return {
    facts: () => [], usage: { summary: () => ({ month: '2026-12', todayUsdMicros: 0, monthUsdMicros: 0, estimated: true }) },
    credentials: { clear: () => ({ saved: false }), save: () => ({ saved: true }), status: () => ({ saved: true }) },
    create(spec, emit) {
      const stream = createEventStream(spec, event => emit(event), () => 100);
      pane.streams.set(spec.terminalId, stream);
      let state = 'starting';
      const open = async mode => {
        stream.provider(spec.providerSessionId || null);
        stream.publish('session.state', { state: 'starting', reason: null });
        if (pane.beforeOpen) await pane.beforeOpen();
        if (pane.failure) throw pane.failure;
        const remote = new pane.host.RemoteConnection({ ...pane.host.findProject(spec.terminalId), id: spec.terminalId },
          { integrationDir, auth: pane.auth, sessionKey: spec.sessionKey, codingPath: spec.cwd, native: true });
        pane.channels.push(remote); await remote.ready;
        const id = spec.providerSessionId || randomUUID();
        pane.opened.push({ agent, mode, id, cwd: spec.cwd, terminalId: spec.terminalId });
        stream.provider(id); state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: id };
      };
      return { start: () => open('start'), resume: () => open('resume'), snapshot: () => ({ ...stream.snapshot(), state }),
        async close() { state = 'stopped'; }, send: async () => ({ status: 'delivered' }), interrupt: async () => {}, answer: async () => ({}) };
    },
  };
}

// The app shell's own parts around an SSH pane: the store, the terminal lifecycle, the shell reports, the terminal IPC, the
// native router with its real spec, and the view; the server is the fixture's fake worker behind a real ssh client. `withheld`: a
// CLI that stands for one without the SSH capability (every registered CLI has it).
async function paneHost(t, { seats = { leadAgent: 'codex' }, probe = 'reachable', withheld = null } = {}) {
  const fixture = await createSSHFixture({ nativeWorker: false, probe, diagnostic: line => t.diagnostic(line) });
  const auth = await new SSHAuthServer().start();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-ssh-view-'));
  const store = new WorkspaceStore(path.join(root, 'workspace.json'));
  const sessions = new Map(), nativeSpecs = new Map(), restorePlans = new Map(), startupErrors = new Map(), output = new Map();
  // history: the conversation each CLI last had in the folder, as the router's lookup reads it. held: set to a list, it takes each
  // look a waiting line of Agentrix's would take again on its timer, for the test to run by hand (lookAgain); null leaves the timer.
  const pane = { fixture, auth, store, sessions, restorePlans, startupErrors, opened: [], channels: [], failure: null, reports: [], history: null, held: null,
    streams: new Map() };
  class FixtureConnection extends RemoteConnection { constructor(project, options) { super(project, { ...options, sshPath }); } }
  const host = pane.host = {
    store, sessions, nativeSpecs, restorePlans, startupErrors, legacyRestoreAgent: 'codex', quitting: false,
    adapters, adapterOf, t: translate, report: error => pane.reports.push(error),
    support: (manifest, name, ...rest) => name === 'ssh.native' && manifest.id === withheld ? { ok: false } : support(manifest, name, ...rest),
    findProject: id => {
      const found = store.findTerminal(id);
      if (!found) throw new Error('项目不存在。');
      return found.project;
    },
    broadcast() {}, scheduleState() {}, captureBranch() {}, remoteBranch() {}, removeBootstrap() {},
    later: (look, ms) => { if (pane.held) pane.held.push(look); else setTimeout(look, ms).unref(); },
    send(channel, payload) { if (channel === 'terminal:data') output.set(payload.id, (output.get(payload.id) || '') + payload.data); },
    fs, path, os, randomUUID, integrationDir, sshAuth: auth, prepareAskpass: () => undefined, RemoteConnection: FixtureConnection,
    InputGate, PromptMarkers, acceptShellEvent, acceptDispatchEvent: () => false,
    createTerminalEnvironment: env => env, withoutAppImage: env => env,
    routing: { endSession() {}, seatsInfo: () => seats },
    readingHistory: { close() {}, summary: () => null }, PromptQueue, CompletionWork, ActionLog, ConversationLog,
    createNativeUsage: () => ({ apply() {}, snapshot: () => null }),
    bindDispatchInbox() {}, disposeDispatchInbox() {}, endSkillSession() {}, stopUsageAccount() {},
    dashboard: { run() {} }, AgentCalls: { forTerminal: () => null }, dispatchedOnly: () => null, applyActivity() {},
    getBranch: () => 'main', app: { getVersion: () => '1.6.12', once() {} }, followClaudeSession: async () => {},
  };
  Object.assign(host, createHostInputs(host), createTerminalLifecycle(host), createShellEvents(host), createSshView(host));
  const router = host.nativeSessions = createRouter({
    claude: provider('claude', pane), codex: provider('codex', pane), agy: provider('agy', pane),
    settings: { get: () => ({ claudePath: 'api-only', codexView: 'native', monthlyBudgetUsd: null }) },
    resolveSpec: (...args) => host.nativeSpec(...args), readHistory: async () => pane.history,
    saveSession: (id, saved) => store.setRestore(id, { terminal: true, codex: true, agent: saved.agent, threadId: saved.providerSessionId,
      nativeTransport: transport(saved.agent), ...(saved.cwd && { cwd: saved.cwd }) }),
    emit() {}, changed: (id, event) => { if (event) host.structuredEvent(id, event); },
    settleStart: (spec, reason) => settleNativeStart(host, spec, reason),
  });
  const listeners = new Map(), register = (name, callback) => listeners.set(name, callback);
  registerTerminalIpc({ handle: register, listen: register, send: host.send, findProject: host.findProject,
    getSession: id => sessions.get(id), hasSession: id => sessions.has(id), nativeHost: id => nativeSpecs.has(id), scheduleState() {} });
  t.after(async () => {
    for (const id of [...sessions.keys()]) host.disposeTerminal(id);
    for (const channel of pane.channels) channel.close();
    await router.close(); auth.close(); await fixture.close();
    fs.rmSync(root, { recursive: true, force: true });
  }, { timeout: 15000 });
  return Object.assign(pane, {
    listeners,
    add: (folder = '/srv/fixture') => store.addSSH({ host: 'fixture', configFile: fixture.configFile, path: folder }).project,
    type: (id, data) => listeners.get('terminal:write')(id, data),
    text: id => output.get(id) || '',
    shell: id => { const s = sessions.get(id); return !!s && !s.nativeStructured && s.status === 'shell'; },
    view: id => { const s = sessions.get(id); return !!s?.nativeStructured && pane.opened.some(item => item.terminalId === id); },
    // The lines Agentrix wrote into a pane's terminal.
    notices: id => (output.get(id) || '').split('\r\n').filter(line => line.startsWith('[Agentrix] ')),
    idle: id => { const s = sessions.get(id); return !!s?.ready && !s.inputDirty; },
    // A live turn of the pane's conversation, the point from which the CLI keeps it and the pane saves it.
    turn(id) { const stream = pane.streams.get(id); stream.turn('turn'); stream.publish('turn.started', { origin: 'user', clientMessageId: null }); },
    // The one waiting line looks again, as its timer would have it do.
    lookAgain() { assert.equal(pane.held.length, 1, 'one line waits'); pane.held.shift()(); },
  });
}

const stays = '这里仍是终端，输入 agentrix 可进入 Agentrix 版面。';

test('a window retry after a refused SSH resume reopens the saved conversation with or without a live shell', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), { host } = pane;
  for (const live of [false, true]) {
    const { id } = pane.add(live ? '/srv/live' : '/srv/exited'), threadId = randomUUID();
    pane.store.setRestore(id, { terminal: true, codex: true, agent: 'codex', threadId });
    pane.failure = Object.assign(new Error('Sign in required'), { code: 'codex_auth_required' });
    await assert.rejects(host.nativeSessions.start(id, { agent: 'codex', resume: true }), { code: pane.failure.code });
    assert.equal(host.nativeSessions.startupBlocked(id), true);
    pane.failure = null;
    if (live) {
      host.startTerminal(id);
      await waitFor(() => pane.shell(id), 'the existing shell');
    }
    host.ownerStartsTerminal(id);
    await waitFor(() => pane.view(id) && !host.sshViewOpening(id), 'the retried view');
    host.ownerStartsTerminal(id);
    assert.deepEqual([host.nativeSessions.startupBlocked(id), pane.opened.at(-1).id, pane.fixture.network.asked, pane.reports], [false, threadId, 1, []]);
  }
});

test('cancelling the SSH shell login leaves the scheduled restore quiet until the owner retries', async t => {
  const pane = await paneHost(t), { host } = pane, { id } = pane.add(), threadId = randomUUID();
  host.RemoteConnection = class extends RemoteConnection {
    constructor(project, options) { super(project, options, () => ({ attach: () => 1, detach() {}, send() {} })); }
  };
  pane.store.setRestore(id, { terminal: true, codex: true, agent: 'codex', threadId, interrupted: true });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  restoreTerminals({ ...host, startTerminal: host.restoreTerminal, isQuitting: () => false });
  host.ownerStartsTerminal(id);
  const shell = pane.sessions.get(id), error = Object.assign(new Error('Cancelled'), { code: 'ssh_auth_cancelled' });
  shell.terminal.fail(error);
  await assert.rejects(shell.terminal.ready, error);
  t.mock.timers.tick(0);
  assert.deepEqual([host.nativeSessions.startupBlocked(id), pane.sessions.get(id).error, pane.opened, pane.store.findTerminal(id).record.restore.threadId], [true, error.message, [], threadId]);
  host.ownerStartsTerminal(id);
  const next = pane.sessions.get(id);
  next.terminal.fail(new Error('Offline'));
  await assert.rejects(next.terminal.ready, /Offline/);
  assert.deepEqual([next !== shell, host.nativeSessions.startupBlocked(id), pane.reports], [true, false, []]);
});

test("the window's own start that reaches a shell the restore just opened changes nothing: the network is still asked and a typed line still keeps the terminal",
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t), command = 'curl -I www.google.com';
    const closed = pane.add('/srv/closed');
    pane.fixture.network.answer = 'no_curl';
    pane.host.startTerminal(closed.id);
    pane.host.ownerStartsTerminal(closed.id);
    await waitFor(() => pane.notices(closed.id).length, 'the line saying why');
    assert.deepEqual([pane.notices(closed.id), pane.shell(closed.id)], [[`[Agentrix] 远端没有 curl，无法用 ${command} 检查外网。${stays}`], true]);

    const typed = pane.add('/srv/typed');
    let answer;
    pane.fixture.network.answer = 'reachable';
    pane.fixture.network.wait = new Promise(resolve => { answer = resolve; });
    pane.host.startTerminal(typed.id);
    await waitFor(() => pane.fixture.network.asked === 2 && pane.shell(typed.id), 'the question');
    pane.type(typed.id, 'echo draft\r');
    pane.host.ownerStartsTerminal(typed.id);
    answer();
    await waitFor(() => pane.notices(typed.id).length, 'the line at the prompt');
    assert.deepEqual([pane.notices(typed.id), pane.shell(typed.id), pane.opened, pane.reports],
      [[`[Agentrix] 你已经在用这个终端，没有自动切换。${stays}`], true, [], []]);
  });

test("a cancelled login of the owner's own split waits for the owner too, and the split stays a terminal", async t => {
  const pane = await paneHost(t), { host } = pane, project = pane.add();
  host.RemoteConnection = class extends RemoteConnection {
    constructor(found, options) { super(found, options, () => ({ attach: () => 1, detach() {}, send() {} })); }
  };
  const split = pane.store.addTerminal(project.id, { ownerShell: true });
  host.ownerStartsTerminal(split);
  const shell = pane.sessions.get(split), error = Object.assign(new Error('Cancelled'), { code: 'ssh_auth_cancelled' });
  shell.terminal.fail(error);
  await assert.rejects(shell.terminal.ready, error);
  assert.equal(host.nativeSessions.startupBlocked(split), true);
  host.restoreTerminal(split);
  assert.equal(pane.sessions.get(split), shell, 'the scheduled restore opens no second connection');
  host.ownerStartsTerminal(split);
  assert.deepEqual([pane.sessions.get(split) !== shell, host.nativeSessions.startupBlocked(split), pane.opened, pane.reports], [true, false, [], []]);
});

test('closing the primary SSH pane during restore keeps it closed after the late failure', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), { host } = pane, { id } = pane.add();
  pane.store.addTerminal(id, { ownerShell: true });
  pane.store.setRestore(id, { terminal: true, codex: true, agent: 'codex', threadId: randomUUID() });
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  pane.beforeOpen = () => { started.resolve(); return pending.promise; };
  host.restoreTerminal(id);
  await started.promise;
  host.disposeTerminal(id);
  pane.store.removeTerminal(id);
  pending.reject(new Error('Closed'));
  await waitFor(() => !host.sshViewOpening(id), 'the failed view to release the login');
  const saved = new WorkspaceStore(pane.store.filename).findTerminal(id).record;
  assert.deepEqual([pane.sessions.has(id), saved.primaryTerminalClosed, saved.restore.terminal, pane.reports], [false, true, false, []]);
});

test('an SSH pane opens as a terminal and goes on to the Agentrix view once the server reaches the outside network: the same pane, one login',
  { timeout: 40000 }, async t => {
    // The seat's model names its CLI, whatever this computer has installed.
    const pane = await paneHost(t, { seats: { lead: 'lead', effective: { lead: { model: 'gpt-6.2-sol' } }, leadAgent: 'claude' } });
    const project = pane.add();
    pane.host.startTerminal(project.id);
    assert.equal(pane.sessions.get(project.id).nativeStructured, undefined, 'a terminal first');
    await waitFor(() => pane.view(project.id), 'the view');
    assert.deepEqual(pane.opened.map(({ agent, mode, terminalId }) => [agent, mode, terminalId]), [['codex', 'start', project.id]]);
    assert.deepEqual([pane.fixture.network.asked, pane.fixture.workers, pane.notices(project.id), pane.reports], [1, 1, [], []]);
    assert.throws(() => pane.type(project.id, 'ls\r'), /请使用原生会话输入框/, 'the pane has no shell left to type into');
  });

test('a server that does not reach the outside network, has no curl or cannot be asked leaves the pane a terminal with one line saying why',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t), command = 'curl -I www.google.com';
    const lines = { unreachable: `${command} 没有连通外网：curl: (6) Could not resolve host: www.google.com。${stays}`,
      no_curl: `远端没有 curl，无法用 ${command} 检查外网。${stays}`, old: `没能在远端运行 ${command}：不支持的远程请求。${stays}` };
    for (const [answer, line] of Object.entries(lines)) {
      const project = pane.add(`/srv/${answer}`);
      pane.fixture.network.answer = answer;
      pane.host.startTerminal(project.id);
      await waitFor(() => pane.notices(project.id).length, `the ${answer} line`);
      assert.deepEqual(pane.notices(project.id), [`[Agentrix] ${line}`], `${answer}: said once, and not typed into the server's shell, which would echo it`);
      assert.ok(pane.shell(project.id), `${answer}: still a terminal`);
      pane.type(project.id, 'echo typed\r');
      await waitFor(() => pane.text(project.id).includes('echo typed'), 'the echo');
    }
    assert.deepEqual([pane.opened, pane.reports, pane.fixture.network.asked], [[], [], 3]);
  });

test('an orchestrator seat on a CLI that cannot run over SSH leaves the terminal, names the CLIs that can and asks nothing of the network',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t, { seats: { leadAgent: 'claude' }, withheld: 'claude' }), project = pane.add();
    pane.host.startTerminal(project.id);
    await waitFor(() => pane.notices(project.id).length, 'the seat line');
    const able = adapters().filter(({ manifest }) => pane.host.support(manifest, 'ssh.native').ok).map(({ manifest }) => manifest.label);
    assert.ok(able.length >= 2 && !able.includes(adapterOf('claude').manifest.label));
    assert.deepEqual(pane.notices(project.id), [`[Agentrix] 总指挥用的 ${adapterOf('claude').manifest.label} 不能在 SSH 项目里运行，这里仍是终端。`
      + `请在「团队与模型」里为总指挥选 ${able.join('、')} 之一，再输入 agentrix。`]);
    pane.type(project.id, 'agentrix\r');
    await waitFor(() => pane.notices(project.id).length === 2, 'the line after agentrix');
    assert.deepEqual([pane.shell(project.id), pane.opened, pane.fixture.network.asked], [true, [], 0], 'agentrix says the same and starts nothing');
  });

test('what the owner typed before the answer came keeps the pane a terminal, and the line waits for an idle prompt', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), project = pane.add();
  let answer;
  pane.fixture.network.wait = new Promise(resolve => { answer = resolve; });
  pane.held = [];
  pane.host.startTerminal(project.id);
  await waitFor(() => pane.fixture.network.asked === 1 && pane.shell(project.id), 'the question');
  pane.type(project.id, 'ls');
  answer();
  await waitFor(() => pane.held.length, 'the line held back');
  pane.lookAgain();
  assert.deepEqual([pane.shell(project.id), pane.opened, pane.notices(project.id), pane.held.length], [true, [], [], 1],
    'nothing is written into the line being typed, however often the line looks');
  pane.type(project.id, '\r');
  await waitFor(() => pane.idle(project.id), 'the prompt after the line');
  pane.lookAgain();
  await waitFor(() => pane.notices(project.id).length, 'the line at the prompt');
  assert.deepEqual(pane.notices(project.id), [`[Agentrix] 你已经在用这个终端，没有自动切换。${stays}`]);
});

test('a paste still being read when the network answers keeps the SSH terminal and goes before the next key', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), { id } = pane.add(), probe = Promise.withResolvers();
  pane.fixture.network.wait = probe.promise;
  pane.held = [];
  pane.host.startTerminal(id);
  await waitFor(() => pane.fixture.network.asked && pane.idle(id), 'the question and prompt');
  const { sessionId } = pane.sessions.get(id), view = { sessionId, viewId: 'a' };
  pane.listeners.get('terminal:attach')(id, view);
  const held = pane.listeners.get('terminal:hold')(id, view, 'a:1');
  probe.resolve();
  await waitFor(() => pane.held.length || pane.notices(id).length || pane.view(id), 'the decision');
  assert.deepEqual([pane.shell(id), pane.held.length, pane.notices(id)], [true, 1, []]);
  pane.type(id, '\r');
  pane.listeners.get('terminal:sync')(id, sessionId, 'a:1', 'echo pasted');
  pane.listeners.get('terminal:write')(id, 'echo pasted', undefined, sessionId, 'a:1');
  await waitFor(() => pane.idle(id) && pane.text(id).includes('echo pasted\r'), 'the echo and next prompt');
  pane.lookAgain();
  await waitFor(() => pane.notices(id).length, 'the line at the next prompt');
  assert.deepEqual([await held, pane.opened, pane.notices(id)], [true, [], ['[Agentrix] 你已经在用这个终端，没有自动切换。' + stays]]);
});

test('agentrix typed in an SSH terminal opens the Agentrix view in the same pane without asking the network again', { timeout: 40000 }, async t => {
  const pane = await paneHost(t, { probe: 'no_curl' }), project = pane.add();
  pane.host.startTerminal(project.id);
  await waitFor(() => pane.notices(project.id).length, 'the line');
  for (const typed of ['claude\r', 'codex\r', 'agy\r']) pane.type(project.id, typed);
  await waitFor(() => pane.text(project.id).includes('agy'), 'the echo');
  assert.deepEqual([pane.shell(project.id), pane.opened], [true, []], 'a CLI typed in the terminal is the owner’s own: nothing is opened or tracked');
  pane.type(project.id, 'agentrix\r');
  await waitFor(() => pane.view(project.id), 'the view');
  assert.deepEqual(pane.opened.map(({ agent, mode, terminalId }) => [agent, mode, terminalId]), [['codex', 'start', project.id]]);
  assert.deepEqual([pane.fixture.network.asked, pane.fixture.workers, pane.reports], [1, 1, []], 'no second question and no second login');
});

test('agentrix typed in an SSH terminal whose orchestrator seat is Claude Code opens the view with Claude Code; a server without claude leaves a terminal that says so',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t, { probe: 'no_curl', seats: { leadAgent: 'claude' } }), project = pane.add();
    pane.failure = remoteFailure(Object.assign(new Error('fixture'), { code: 'claude_cli_required' }));
    pane.host.startTerminal(project.id);
    await waitFor(() => pane.notices(project.id).length, 'the no-curl line');
    pane.type(project.id, 'agentrix\r');
    await waitFor(() => pane.notices(project.id).length === 2, 'the failed start’s line');
    assert.equal(pane.notices(project.id)[1], `[Agentrix] Agentrix 版面没有启动成功：${pane.failure.message}已回到终端，输入 agentrix 可重试。`);
    assert.ok(pane.shell(project.id), 'still a terminal');
    pane.failure = null;
    pane.type(project.id, 'agentrix\r');
    await waitFor(() => pane.view(project.id), 'the view');
    assert.deepEqual(pane.opened.map(({ agent, mode, terminalId }) => [agent, mode, terminalId]), [['claude', 'start', project.id]]);
    assert.deepEqual([pane.fixture.network.asked, pane.fixture.workers, pane.reports], [1, 1, []]);
  });

test('agentrix typed in the owner’s own split is refused with a line: the split stays a terminal and nothing is asked of the network',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t), project = pane.add();
    const split = pane.store.addTerminal(project.id, { ownerShell: true });
    pane.host.startTerminal(split);
    await waitFor(() => pane.shell(split), 'the split');
    pane.type(split, 'agentrix\r');
    await waitFor(() => pane.notices(split).length, 'the refusal');
    assert.deepEqual(pane.notices(split), ['[Agentrix] 这个分屏是你自己的终端，会一直是终端。要进入 Agentrix 版面，请在项目的主窗格里输入 agentrix。']);
    assert.deepEqual([pane.shell(split), pane.opened, pane.fixture.network.asked, pane.reports], [true, [], 0, []]);
    pane.store.removeTerminal(project.id);
    assert.deepEqual([project.terminals[0].ownerShell, pane.shell(split), pane.opened, pane.fixture.network.asked], [undefined, true, [], 0]);
  });

test("the owner's own split that is still signing in as the main pane closes stays a terminal: nothing is asked of the network and no line is said",
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t), project = pane.add();
    const split = pane.store.addTerminal(project.id, { ownerShell: true });
    pane.host.startTerminal(split);
    pane.store.removeTerminal(project.id);
    await waitFor(() => pane.shell(split) && pane.idle(split), 'the split at its prompt');
    pane.type(split, 'echo here\r');
    await waitFor(() => pane.text(split).includes('echo here'), 'the echo');
    assert.deepEqual([pane.shell(split), pane.notices(split), pane.opened, pane.fixture.network.asked, pane.reports], [true, [], [], 0, []]);
  });

test('agentrix in a lone SSH split clears a stale owner shell flag before opening the view', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), project = pane.add(), split = pane.store.addTerminal(project.id, { ownerShell: true });
  pane.host.startTerminal(split);
  await waitFor(() => pane.shell(split), 'the split');
  project.primaryTerminalClosed = true;
  let published = false;
  pane.host.broadcast = () => {
    if (pane.shell(split)) published = !JSON.parse(fs.readFileSync(pane.store.filename, 'utf8')).projects[0].terminals[0].ownerShell;
  };
  pane.type(split, 'agentrix\r');
  await waitFor(() => pane.view(split) || pane.notices(split).length, 'the answer to agentrix');
  assert.deepEqual([pane.view(split), published, pane.fixture.network.asked, pane.reports], [true, true, 0, []]);
});

test('a pane restored with a saved conversation asks the network first: a failed look leaves a terminal, and agentrix resumes the conversation in its folder',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t, { probe: 'unreachable', seats: { leadAgent: 'claude' } }), kept = [];
    for (const answer of ['unreachable', 'reachable']) {
      const project = pane.add(`/srv/${answer}`), threadId = randomUUID(), cwd = `/srv/${answer}/sub`;
      pane.store.setRestore(project.id, { terminal: true, codex: true, agent: 'agy', threadId, nativeTransport: transport('agy'), cwd });
      pane.restorePlans.set(project.id, { codex: true, cwd });
      pane.fixture.network.answer = answer;
      pane.host.restoreTerminal(project.id);
      kept.push({ project, threadId, cwd });
      if (answer === 'reachable') { await waitFor(() => pane.view(project.id), 'the restored view'); continue; }
      await waitFor(() => pane.notices(project.id).length, 'the line');
      assert.ok(pane.shell(project.id));
      // The terminal moves about; the conversation's folder is the one it is resumed in.
      pane.type(project.id, 'cd /tmp\r');
      await waitFor(() => pane.sessions.get(project.id).lastShellEventSequence === 2, 'the prompt in /tmp');
      assert.partialDeepStrictEqual(project.restore, { terminal: true, agent: 'agy', threadId, nativeTransport: transport('agy'), cwd });
      pane.type(project.id, 'agentrix\r');
      await waitFor(() => pane.view(project.id), 'the resumed view');
    }
    assert.deepEqual(pane.opened, kept.map(({ project, threadId, cwd }) => ({ agent: 'agy', mode: 'resume', id: threadId, cwd, terminalId: project.id })),
      'the saved conversation’s own CLI and folder, whatever the seat says now');
    assert.deepEqual([pane.fixture.network.asked, pane.fixture.workers, pane.reports], [2, 1, []]);
  });

test('a pane without a saved conversation opens a new one, never the one the CLI last had in that folder', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), project = pane.add(), other = randomUUID();
  pane.history = { codex: { id: other, at: 1 } };
  pane.host.startTerminal(project.id);
  await waitFor(() => pane.view(project.id), 'the view');
  // The first message of a pane's box asks main to resume: for an SSH pane that is its saved conversation or a new one too.
  const split = pane.store.addTerminal(project.id);
  await pane.host.nativeSessions.start(split, { agent: 'codex', resume: true });
  assert.deepEqual(pane.opened.map(({ mode, terminalId }) => [mode, terminalId]), [['start', project.id], ['start', split]]);
  assert.ok(pane.opened.every(({ id }) => id !== other), 'the conversation of that folder the owner holds elsewhere is left alone');
  assert.deepEqual(pane.reports, []);
});

test('restarting a pane that shows the view opens its terminal and asks the network again, then resumes the pane’s own conversation; a failed look keeps it saved',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t), project = pane.add();
    pane.host.startTerminal(project.id);
    await waitFor(() => pane.view(project.id), 'the view');
    const [{ id: threadId }] = pane.opened;
    pane.turn(project.id);
    assert.equal(project.restore.threadId, threadId);
    assert.equal(await pane.host.restartPane(project.id), true);
    assert.equal(pane.sessions.get(project.id).nativeStructured, undefined, 'a terminal first, as on any open');
    await waitFor(() => pane.opened.length === 2 && pane.view(project.id), 'the view again');
    assert.deepEqual([pane.opened[1].mode, pane.opened[1].id, pane.fixture.network.asked], ['resume', threadId, 2]);
    pane.fixture.network.answer = 'unreachable';
    assert.equal(await pane.host.restartPane(project.id), true);
    await waitFor(() => pane.notices(project.id).length, 'the line');
    assert.match(pane.notices(project.id)[0], /没有连通外网/);
    assert.deepEqual([pane.shell(project.id), pane.opened.length, project.restore.threadId, pane.fixture.network.asked], [true, 2, threadId, 3]);
    pane.type(project.id, 'agentrix\r');
    await waitFor(() => pane.opened.length === 3, 'the view on agentrix');
    assert.deepEqual([pane.opened[2].mode, pane.opened[2].id, pane.reports], ['resume', threadId, []]);
  });

test('an owner restart resumes the confirmed SSH thread even before the first turn', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), project = pane.add();
  pane.host.startTerminal(project.id);
  await waitFor(() => pane.view(project.id), 'the view');
  const [{ id }] = pane.opened;
  assert.equal(project.restore.threadId, id);
  assert.equal(await pane.host.restartPane(project.id), true);
  await waitFor(() => pane.opened.length === 2 && pane.view(project.id), 'the view again');
  assert.deepEqual([pane.opened[1].mode, pane.opened[1].id], ['resume', id]);
  assert.deepEqual([pane.notices(project.id), pane.reports], [[], []]);
});

test('a line decided before the shell is up waits for the banner and the first prompt: banner, prompt, then Agentrix’s line', { timeout: 40000 }, async t => {
  const pane = await paneHost(t, { seats: { leadAgent: 'claude' }, withheld: 'claude' }), project = pane.add();
  let show;
  pane.fixture.prompt.wait = new Promise(resolve => { show = resolve; });
  pane.held = [];
  pane.host.startTerminal(project.id);
  await waitFor(() => pane.held.length, 'the line, decided and held back');
  assert.deepEqual([pane.notices(project.id), pane.text(project.id).includes('AGENTRIX / SSH')], [[], false], 'nothing is written above the banner');
  show();
  await waitFor(() => pane.idle(project.id), 'the first prompt');
  pane.lookAgain();
  await waitFor(() => pane.notices(project.id).length, 'the seat line');
  const text = pane.text(project.id), at = part => text.indexOf(part);
  assert.ok(at('AGENTRIX / SSH') >= 0 && at('AGENTRIX / SSH') < at('SSH_TEST> ') && at('SSH_TEST> ') < at('[Agentrix] '), JSON.stringify(text));
  assert.deepEqual([pane.notices(project.id).length, pane.fixture.network.asked, pane.reports], [1, 0, []]);
});

test('what the owner typed ahead of the first prompt is a line still open at that prompt: the pane is not ready and Agentrix’s line waits for its end',
  { timeout: 40000 }, async t => {
    const pane = await paneHost(t, { probe: 'no_curl' }), project = pane.add();
    let show;
    pane.fixture.prompt.wait = new Promise(resolve => { show = resolve; });
    pane.held = [];
    pane.host.startTerminal(project.id);
    const s = pane.sessions.get(project.id);
    await waitFor(() => s.terminal.connected, 'the worker');
    pane.type(project.id, 'pw');
    show();
    await waitFor(() => pane.fixture.network.asked === 1 && s.ready && pane.held.length, 'the prompt, the answer and the line held back');
    pane.lookAgain();
    assert.deepEqual([pane.idle(project.id), pane.notices(project.id), pane.held.length], [false, [], 1],
      'the prompt holds a half-typed line: not ready, nothing written into it');
    pane.type(project.id, 'd\r');
    await waitFor(() => pane.idle(project.id), 'the next prompt');
    pane.lookAgain();
    await waitFor(() => pane.notices(project.id).length, 'the line at the next prompt');
    assert.deepEqual([pane.idle(project.id), pane.notices(project.id).length, pane.opened, pane.reports, pane.held], [true, 1, [], [], []]);
  });

test('a view that fails to start comes back to a terminal that says why, with nothing asked again and no reason left on the pane', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), project = pane.add();
  pane.failure = new Error('远端的 Codex 没有登录。');
  pane.host.startTerminal(project.id);
  const first = pane.sessions.get(project.id);
  await waitFor(() => pane.notices(project.id).length, 'the line');
  // The reason is the router's own sentence for a provider that did not start.
  assert.equal(pane.notices(project.id).length, 1);
  assert.match(pane.notices(project.id)[0], /^\[Agentrix\] Agentrix 版面没有启动成功：[^：]+。已回到终端，输入 agentrix 可重试。$/);
  await waitFor(() => pane.shell(project.id), 'the terminal');
  assert.notEqual(pane.sessions.get(project.id), first, 'the terminal the view took is replaced by a new one');
  assert.deepEqual([pane.opened, pane.startupErrors.size, pane.fixture.network.asked, pane.fixture.workers], [[], 0, 1, 1]);
  pane.failure = null;
  pane.type(project.id, 'agentrix\r');
  await waitFor(() => pane.view(project.id), 'the view on the next try');
  assert.deepEqual(pane.reports, []);
});

test('a view the server can never run comes back to a terminal as well: a start that will not be tried again by itself still leaves one', { timeout: 40000 }, async t => {
  const pane = await paneHost(t), project = pane.add();
  // The router bars its own retries after this failure (a server whose worker lacks the CLI); the pane must not be left with nothing.
  pane.failure = Object.assign(new Error('Remote SSH worker does not support this CLI.'), { category: 'unsupported' });
  pane.host.startTerminal(project.id);
  const first = pane.sessions.get(project.id);
  await waitFor(() => pane.notices(project.id).length, 'the line');
  assert.match(pane.notices(project.id)[0], /^\[Agentrix\] Agentrix 版面没有启动成功：.+已回到终端，输入 agentrix 可重试。$/);
  await waitFor(() => pane.shell(project.id), 'the terminal');
  assert.notEqual(pane.sessions.get(project.id), first, 'the terminal the view took is replaced by a new one');
  assert.deepEqual([pane.opened, pane.startupErrors.size], [[], 0]);
});
