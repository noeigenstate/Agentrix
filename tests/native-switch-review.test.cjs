const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createNativeSessions } = require('../electron/features/native-session/index.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { InputGate, SubmissionTracker, isTerminalResponse } = require('../electron/terminal-input.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { ConversationLog } = require('../electron/conversation.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { defineMain } = require('./helpers/main-modules.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const tick = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)); };
const draft = { version: 1, text: '', images: [], undelivered: [] };
async function fixture(t, { native = false, ssh = false, apiOnly = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-switch-review-'));
  const project = { id: 'p', path: directory, kind: ssh ? 'ssh' : 'local' }, events = [], created = [], phaseListeners = new Set();
  let saved = true, facade;
  t.after(async () => {
    host.gate?.dispose(); await facade?.close(); context.disposeDispatchInbox?.();
    for (const s of context.sessions.values()) s.calls?.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const host = { terminalId: 't', projectId: 'p', agent: 'claude', cliActive: true, sessionId: 'pty', status: 'codex',
    nativeRuntimeSessionId: 'r', nativeStructured: native, nativeSpec: {}, cliState: { sessionId: 'pty', state: 'idle' },
    submissions: new SubmissionTracker(), promptQueue: new PromptQueue(), completionWork: new CompletionWork(), approval: { invalidate() {} } };
  const context = { createNativeUsage: require('../electron/features/native-session/agent-usage.cjs').createNativeUsage, sessions: new Map([['t', host]]), store: { findTerminal: () => ({ project, record: { restore: {} } }) },
    nativeSpecs: new Map(), randomUUID: require('node:crypto').randomUUID, wholeThread: value => !!value, launchPlans: new Map(), quitting: false,
    fs, process, clearTimeout, readingHistory: { close() {} }, stopUsageAccount() {}, endSkillSession() {}, routing: { endSession() {} }, report(error) { throw error; },
    InputGate, isTerminalResponse, nativeSessions: null, scheduleState() {}, broadcast() {}, setTimeout, applyActivity() {}, findProject: () => project,
    PromptQueue, CompletionWork, ActionLog, ConversationLog, dashboard: { run() {} }, t: value => value,
    AgentCalls, sameDirectory: require('../electron/session-files.cjs').sameDirectory, path, os: { homedir: () => directory }, claudeConfigDir: () => directory, send() {} };
  context.store.setRestore = () => {};
  vm.createContext(context);
  defineMain(context, 'localSwitchSessions', 'observeSwitchTerminal', 'retainAgentState', 'prepareSwitchTerminal', 'activateNative', 'writeBootstrap',
    'bindDispatchInbox', 'disposeDispatchInbox');
  Object.assign(context, createDispatchIntake(context));
  host.terminal = { write() {} };
  const lifecycle = createTerminalLifecycle(context);
  lifecycle.bindTerminalInput(host);
  context.disposeTerminal = lifecycle.disposeTerminal;
  context.structuredEvent = createShellEvents(context).structuredEvent;
  const { activateNative } = context; assert.ok(activateNative);
  const provider = { resetAvailability() {}, credentials: { status: () => ({ saved }), clear() { saved = false; return { saved }; }, save() { saved = true; return { saved }; } },
    usage: { summary: () => ({}) }, facts: () => saved ? [] : [{ name: 'key', reason: { code: 'claude.no_key' } }], create(spec, emit) {
      const stream = createEventStream(spec, emit); let state = 'idle';
      const runtime = { closed: false, sent: 0, background: { known: true, count: 2 },
        start() { stream.publish('session.state', { state: 'starting' }); stream.publish('session.state', { state }); }, resume() { return this.start(); }, prepareResume() {},
        snapshot: () => ({ ...stream.snapshot(), state }), activity: () => runtime.background,
        send() { runtime.sent++; return { status: 'queued' }; }, close() { runtime.closed = true; state = 'stopped'; stream.publish('session.state', { state }); },
        state(value) { state = value; stream.publish('session.state', { state }); } };
      created.push(runtime); return runtime;
    } };
  context.store.projects = [project];
  const { validateProject } = createNativeHost(context).nativeRouterOptions();
  facade = createNativeSessions({ directory, claude: provider, resolveSpec: id => ({ owner: 'gui', projectId: 'p', terminalId: id, agent: 'claude', cwd: directory }),
    terminalSessions: context.localSwitchSessions, observeTerminal: context.observeSwitchTerminal, validateProject,
    switchOptions: { handoffTimeoutMs: 20 }, connections: async () => ({}), emit: event => {
      events.push(event);
      if (event.type === 'switch.updated') for (const listener of phaseListeners) listener(event.payload.phase);
    },
    changed: (_id, event) => { if (event) context.structuredEvent('t', event); },
    activateNative, terminal: () => { host.nativeStructured = false; } });
  context.nativeSessions = facade; host.observeNativeSwitch = () => facade.observe('t');
  facade.getSettings();
  const handlers = new Map(); facade.register((name, fn) => handlers.set(name, fn));
  await handlers.get('native:settings-set')({ claudePath: native ? (apiOnly ? 'api-only' : 'api-then-terminal') : 'terminal-only' });
  if (native) await facade.start('t', { agent: 'claude' });
  const settings = patch => handlers.get('native:settings-set')(patch);
  const answer = action => { const state = facade.switchState('t'); return facade.answer('t', facade.snapshot('t')?.runtimeSessionId || 't', state.requestId,
    { switch: { changeId: state.changeId, requestId: state.requestId, action } }); };
  const waitForPhase = phase => facade.switchState('t')?.phase === phase ? Promise.resolve() : new Promise((resolve, reject) => {
    const listener = next => {
      if (next !== phase) return;
      clearTimeout(timer); phaseListeners.delete(listener); resolve();
    };
    const timer = setTimeout(() => { phaseListeners.delete(listener); reject(new Error(`Switch did not reach ${phase}`)); }, 1000 * timeoutScale);
    phaseListeners.add(listener);
  });
  return { facade, host, context, events, created, settings, answer, handlers, directory, waitForPhase };
}



