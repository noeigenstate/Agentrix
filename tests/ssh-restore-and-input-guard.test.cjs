const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { createSshView } = require('../electron/features/ssh/view.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { InputGate } = require('../electron/terminal-input.cjs');

function pane(restoreSessions) {
  const restore = { terminal: true, agent: 'codex', threadId: 'saved', interrupted: true };
  const project = { id: 'p', kind: 'ssh', restore }, calls = [], writes = [], handlers = {};
  const ready = Promise.withResolvers(), opened = Promise.withResolvers(), stayed = Promise.withResolvers();
  const host = {
    ...require('../electron/features/cli-adapters/registry.cjs'), InputGate, sessions: new Map(), restorePlans: new Map(), startupErrors: new Map(),
    store: { settings: { restoreSessions }, findTerminal: () => ({ project, record: project }), setRestore: (_, patch) => Object.assign(restore, patch) },
    t: text => text, report: assert.fail, findProject: () => project, randomUUID: () => 'session', prepareAskpass() {},
    withoutAppImage() {}, createTerminalEnvironment() {}, captureBranch() {}, broadcast() {},
    RemoteConnection: class {
      connected = false;
      ready = ready.promise;
      onData() {} onExit() {} holdLink() { return opened.resolve; }
      async request() { return { reachable: !this.offline }; }
      notice() { stayed.resolve(); }
      send(packet) { writes.push(Buffer.from(packet.data, 'base64').toString()); return !this.refuse; }
    },
    nativeSessions: {
      async start(_, options) { calls.push(options); return { runtimeSessionId: 'runtime' }; },
      async continueInterrupted() { calls.push('continue'); },
    },
  };
  Object.assign(host, createTerminalLifecycle(host), createSshView(host));
  const register = (name, fn) => { handlers[name] = fn; };
  registerTerminalIpc({ handle: register, listen: register, getSession: id => host.sessions.get(id), findProject: host.findProject,
    startTerminal: host.ownerStartsTerminal, scheduleState() {} });
  return { host, handlers, calls, writes, opened: opened.promise, stayed: stayed.promise,
    connect() { host.sessions.get('p').terminal.connected = true; ready.resolve(); } };
}

test('opening, restarting and typing agentrix resume an interrupted SSH conversation without continuing it', async () => {
  for (const enabled of [false, true]) for (const action of ['expand', 'restart', 'agentrix', 'disabled']) {
    const p = pane(enabled);
    if (action === 'restart') {
      p.host.disposeTerminal = () => {};
      await p.host.restartPane('p');
    } else if (action === 'expand') p.handlers['terminal:start']('p', { allowContinue: true });
    else {
      p.host.restoreTerminal('p');
      if (action === 'disabled') p.host.store.settings.restoreSessions = false;
      else p.host.sessions.get('p').terminal.offline = true;
    }
    p.connect();
    if (action === 'agentrix') {
      const s = p.host.sessions.get('p');
      s.ready = true;
      await p.stayed;
      p.host.openSshView(s);
    }
    await p.opened;
    assert.deepEqual(p.calls, [{ agent: 'codex', resume: true }], action);
  }
});

test('keys and paste before SSH is connected never queue or prevent the automatic view', async () => {
  const p = pane(false);
  p.host.ownerStartsTerminal('p');
  const s = p.host.sessions.get('p'), view = { sessionId: s.sessionId, viewId: 'a' };
  p.handlers['terminal:attach']('p', view);
  s.gate.output('\x1b[6n', 1);
  assert.deepEqual([p.handlers['terminal:write']('p', 'early'), await p.handlers['terminal:hold']('p', view, 'a:1')], [false, false]);
  p.connect(); s.gate.parsed(1);
  await p.opened;
  assert.deepEqual([p.writes, !!s.ownerTyped, !!s.inputDirty, !!s.lineOpen, p.calls.length], [[], false, false, false, 1]);
});

test('only successful SSH writes count as typing, including keys and pastes held behind a cursor query', async () => {
  const p = pane(true), write = (data, pasteId) => p.handlers['terminal:write']('p', data, undefined, 'session', pasteId);
  p.host.ownerStartsTerminal('p');
  const s = p.host.sessions.get('p'), view = { sessionId: s.sessionId, viewId: 'a' };
  p.handlers['terminal:attach']('p', view);
  s.terminal.connected = true;
  s.terminal.refuse = true;
  assert.equal(write('refused'), false);
  s.gate.output('\x1b[6n', 1);
  const held = p.handlers['terminal:hold']('p', view, 'a:1');
  write('paste', 'a:1'); write('key'); s.gate.parsed(1);
  assert.deepEqual([await held, !!s.ownerTyped, !!s.inputDirty, !!s.lineOpen], [false, false, false, false]);
  s.terminal.refuse = false;
  s.gate.output('\x1b[6n', 2); write('ok');
  assert.equal(!!s.ownerTyped, false);
  s.gate.parsed(2);
  assert.deepEqual([p.writes, s.ownerTyped, s.lineOpen], [['refused', 'paste', 'key', 'ok'], true, true]);
});
