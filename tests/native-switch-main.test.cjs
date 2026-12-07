const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { defineMain } = require('./helpers/main-modules.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');

function fixture({ wrongIdentity = false } = {}) {
  const agent = 'claude';
  const call = { id: 'dispatch:worker', dispatch: true, title: 'Worker', cwd: '/synthetic' }, saves = [], signals = [];
  const old = { nativeStructured: true, sessionId: 'old-pty', sessionKey: 'same-key', controlCapability: 'same-capability',
    bootstrapFile: '/synthetic/old-bootstrap', nativeSpec: {}, terminalId: 't', projectId: 'p', agent, cliActive: true,
    claudeSessionId: 'same-conversation', promptQueue: { items: [], changed() {} }, completionWork: { changed() {} }, calls: { byId: () => call } };
  const project = { id: 'p', kind: 'local', path: '/synthetic' };
  const sessions = new Map([['t', old]]);
  const context = { sessions, nativeSpecs: new Map(), launchPlans: new Map(), store: { findTerminal: () => ({ project }), setRestore: (_id, value) => saves.push(value) },
    launchCommand: (_agent, history) => { assert.equal(history.id, 'same-conversation'); return 'synthetic-resume'; }, broadcast() {},
    startTerminal(id, _starting, previous) {
      sessions.set(id, { sessionId: 'new-pty', terminalId: id, projectId: 'p', agent, cliActive: true,
        sessionKey: 'same-key', controlCapability: 'same-capability', bootstrapFile: '/synthetic/new-bootstrap', switchPreviousHost: previous,
        native: null, reportedThreadId: null,
        claudeSessionId: wrongIdentity ? 'wrong-conversation' : 'same-conversation', status: wrongIdentity ? 'exited' : 'codex',
        cliState: { sessionId: 'new-pty', state: 'idle' }, completionWork: { changed() {} }, promptQueue: { changed() {} } });
    }, disposeTerminal(id, options) { assert.equal(options.preserveSwitch, true); sessions.delete(id); },
    findProject: () => project, applyActivity: () => signals.push('activity'), scheduleState: () => signals.push('state'),
    publishCliState(host, state) { host.cliState = { sessionId: host.sessionId, state }; },
  };
  vm.createContext(context);
  defineMain(context, 'localSwitchSessions', 'observeSwitchTerminal', 'retainAgentState', 'prepareSwitchTerminal');
  context.resolveIntervention = createDispatchIntake(context).resolveIntervention;
  return { context, old, saves, signals, sessions };
}

