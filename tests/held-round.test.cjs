const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');

// Two conversation panes of one project, fed the structured events of their native sessions.
function app(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-round-'));
  const store = new WorkspaceStore(path.join(dir, 'workspace.json')), { project } = store.add(dir);
  const one = project.id, two = store.addTerminal(one), sessions = new Map(), LogStub = class { current() { return null; } };
  let now = 2000, alerts = 0;
  const spec = id => ({ owner: 'gui', terminalId: id, projectId: one, runtimeSessionId: `rt-${id}`, agent: 'claude', sessionId: `s-${id}`, sessionKey: `k-${id}`, cwd: dir });
  const deps = {
    fs, path, sessions, store, nativeSpecs: new Map([one, two].map(id => [id, spec(id)])), PromptQueue, CompletionWork, ActionLog: LogStub, ConversationLog: LogStub,
    nativeSessions: { forget: async () => {}, stop: async () => {}, tokenRate: () => null }, createNativeUsage: () => ({ apply() {} }),
    AgentCalls: { forTerminal: () => null }, routing: { endSession() {} }, bindDispatchInbox() {}, disposeDispatchInbox() {}, dashboard: { run() {} },
    Date: class extends Date { static now() { return now; } }, now: () => now, broadcast() {}, scheduleState() {}, summarizeTask: () => '',
    scrubProjectSkills: async () => {}, notifyCompletion() { alerts++; }, t: text => text, report: assert.fail, quitting: false,
  };
  Object.assign(deps, createTurnActivity(deps), createTerminalLifecycle(deps));
  const shell = createShellEvents(deps);
  const emit = (id, type, payload, turnId) => shell.structuredEvent(id, { type, payload, turnId, runtimeSessionId: `rt-${id}`,
    providerSessionId: `p-${id}`, transport: 'claude-sdk', receivedAtMs: ++now });
  t.after(() => {
    for (const s of sessions.values()) { s.completionWork.reset(); s.promptQueue.reset(); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const id of [one, two]) emit(id, 'session.state', { state: 'starting' });
  return {
    one, two, deps, project, sessions, emit,
    start: (id, turnId, origin = 'user') => emit(id, 'turn.started', { origin, clientMessageId: turnId }, turnId),
    end: (id, turnId, status = 'completed') => emit(id, 'turn.completed', { status }, turnId),
    async close(id) { deps.disposeTerminal(id); store.removeTerminal(id); await null; },
    told: () => [project.unread, alerts],
  };
}

const ENDINGS = {
  stopped: h => h.end(h.two, 't2', 'interrupted'),
  failed: h => h.end(h.two, 't2', 'failed'),
  died: h => h.emit(h.two, 'session.state', { state: 'failed', reason: 'gone' }),
  closed: h => h.close(h.two),
  completed: h => h.end(h.two, 't2'),
};

test('a round held back by another pane alerts once when that pane is stopped, fails, dies or is closed', async t => {
  for (const [name, finish] of Object.entries(ENDINGS)) {
    const h = app(t);
    h.start(h.one, 't1'); h.start(h.two, 't2');
    h.end(h.one, 't1');
    assert.deepEqual(h.told(), [0, 0], `${name}: held while the other pane works`);
    await finish(h);
    assert.deepEqual([...h.told(), h.project.completionArmed], [1, 1, false], name);
    h.deps.replayCompletion(h.project, h.sessions.get(h.one));
    h.start(h.one, 'bg', 'automatic'); h.end(h.one, 'bg');
    assert.deepEqual(h.told(), [1, 1], `${name}: nothing later tells it again`);
  }
});

test('a round the owner stopped and a background turn get no alert when the other pane ends', async t => {
  for (const [name, finish] of Object.entries(ENDINGS).filter(([name]) => name !== 'completed')) {
    const stopped = app(t);
    stopped.start(stopped.one, 't1'); stopped.start(stopped.two, 't2');
    stopped.end(stopped.one, 't1', 'interrupted');
    await finish(stopped);
    assert.deepEqual(stopped.told(), [0, 0], `${name}: stopped round`);

    const background = app(t);
    background.start(background.two, 't2');
    background.start(background.one, 'bg', 'automatic'); background.end(background.one, 'bg');
    await finish(background);
    assert.deepEqual(background.told(), [0, 0], `${name}: background turn`);
  }
});

test('a held round waits for a message queued behind the stopped one, and gives way to the owner’s next one in its own pane', t => {
  const queued = app(t);
  queued.start(queued.one, 't1'); queued.start(queued.two, 't2');
  queued.end(queued.one, 't1');
  queued.sessions.get(queued.two).promptQueue.enqueue('next', 3000, 'm3');
  queued.end(queued.two, 't2', 'interrupted');
  assert.deepEqual(queued.told(), [0, 0]);
  queued.sessions.get(queued.two).promptQueue.cancel('next', 3000, 'm3');
  queued.start(queued.two, 't3'); queued.end(queued.two, 't3', 'interrupted');
  assert.deepEqual(queued.told(), [1, 1]);

  const again = app(t);
  again.start(again.one, 't1'); again.start(again.two, 't2');
  again.end(again.one, 't1');
  again.start(again.one, 't3'); again.end(again.one, 't3', 'interrupted');
  again.end(again.two, 't2', 'interrupted');
  assert.deepEqual(again.told(), [0, 0]);
});

test('closing the pane whose round is held, or quitting, tells nothing', async t => {
  for (const quitting of [false, true]) {
    const h = app(t);
    h.start(h.one, 't1'); h.start(h.two, 't2');
    h.end(h.one, 't1');
    h.deps.quitting = quitting;
    await h.close(quitting ? h.two : h.one);
    if (!quitting) h.end(h.two, 't2', 'interrupted');
    assert.deepEqual(h.told(), [0, 0], quitting ? 'quitting' : 'held pane closed');
  }
});
