// What waits for the owner raises the title count, the tray mark and one flash while the window is in the background.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createWindowHost } = require('../electron/app/window-host.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { projectState } = require('../src/shared/project-state.ts');

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const calls = new AgentCalls({ terminalId: 'p', dispatchAlive: () => true, now: Date.now });
  t.after(() => calls.dispose());
  const session = { terminalId: 'p', agent: 'claude', cliActive: true, nativeState: 'running', codexActivity: 'working', calls,
    actions: { current: () => null }, promptQueue: { list: () => [] } };
  const sessions = new Map([['p', session]]), flashes = [], shown = {};
  const store = { projects: [{ id: 'p', name: 'p', path: '/p', unread: 0, terminals: [] }], settings: { language: 'zh' } };
  const window = { focused: false, isDestroyed: () => false, isFocused() { return this.focused; }, isFullScreen: () => false,
    setTitle: title => { shown.title = title; }, flashFrame: on => { if (on) flashes.push(on); } };
  const tray = { isDestroyed: () => false, setImage: image => { shown.icon = path.basename(image); }, setToolTip() {} };
  const host = createWindowHost({ process: { platform: 'win32' }, nativeImage: { createFromPath: file => file }, path, root: '/app', sessions, store, window, tray, t: text => text });
  const { publicState } = createPublicState({ sessions, store, app: { getVersion: () => 'test' }, t: text => text, getBranch: () => '', localShell: () => ({ kind: 'bash' }),
    startupErrors: new Map(), dispatchedOnly: s => ({ calls: s?.calls?.snapshot(null) ?? [] }) });
  return { session, window, calls,
    member() {
      const id = randomUUID(), base = { id, agent: 'codex', cwd: '/p', seat: 'developer', role: '执行', title: 'Build' };
      assert.equal(calls.dispatch({ type: 'dispatch-declared', ...base, requested: {}, at: Date.now() }), true);
      assert.equal(calls.dispatch({ type: 'dispatch-start', ...base, model: 'm', sessionId: 's', startedAt: Date.now() }), true);
      return calls.calls.get(id);
    },
    // Each look also holds main's count to the rule the page draws by.
    look() {
      host.updateIndicators();
      const needs = ['decide', 'awaiting', 'stuck'].includes(projectState(publicState().projects[0]).kind);
      assert.deepEqual(shown, { title: needs ? '(1) Kapelo' : 'Kapelo', icon: needs ? 'icon-alert.png' : 'icon.png' });
      return [needs, flashes.length];
    } };
}

test('an approval of the conversation counts while it waits and flashes once; the next one flashes again', t => {
  const h = fixture(t);
  assert.deepEqual(h.look(), [false, 0]);
  h.session.nativeState = 'waiting';
  assert.deepEqual(h.look(), [true, 1]);
  t.mock.timers.tick(60_000);
  assert.deepEqual(h.look(), [true, 1], 'one that only goes on is told once');
  h.session.nativeState = 'running';
  assert.deepEqual(h.look(), [false, 1]);
  h.session.nativeState = 'waiting';
  assert.deepEqual(h.look(), [true, 2]);
  h.session.cliActive = false;
  assert.deepEqual(h.look(), [false, 2], 'an ended session waits for nothing');
});

test('a member that waits flashes once, also where a failed read hides its wait for a moment; a later wait is a new one', t => {
  const h = fixture(t), call = h.member();
  assert.deepEqual(h.look(), [false, 0]);
  h.calls.noteWaiting(call, 'owner');
  assert.deepEqual(h.look(), [true, 1]);
  h.calls.noteWaiting(call, null);
  assert.deepEqual(h.look(), [false, 1]);
  t.mock.timers.tick(2500);
  h.calls.noteWaiting(call, 'owner');
  assert.deepEqual(h.look(), [true, 1]);
  h.calls.noteWaiting(call, null);
  h.look();
  t.mock.timers.tick(30_000);
  h.calls.noteWaiting(call, 'owner');
  assert.deepEqual(h.look(), [true, 2]);
});

test('a member confirmed stuck counts and flashes once; its end takes the count away', t => {
  const h = fixture(t), call = h.member(), at = Date.now();
  const observe = () => h.calls.observeDispatchActivity(call, { createdAt: at, confirmedAt: at, activity: { confirmedAt: at, turnEndedAt: at } }, true);
  observe();
  assert.deepEqual(h.look(), [false, 0]);
  t.mock.timers.tick(15_000);
  observe();
  assert.equal(call.stuck.reason, 'not_ending');
  assert.deepEqual(h.look(), [true, 1]);
  observe();
  assert.deepEqual(h.look(), [true, 1]);
  h.calls.dispatch({ type: 'dispatch-end', id: call.key, model: 'm', reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, endedAt: Date.now() });
  assert.deepEqual(h.look(), [false, 1]);
});

test('nothing flashes while the window has the focus, nor later for what began then', t => {
  const h = fixture(t);
  h.window.focused = true;
  h.session.nativeState = 'waiting';
  assert.deepEqual(h.look(), [true, 0]);
  h.window.focused = false;
  assert.deepEqual(h.look(), [true, 0]);
});
