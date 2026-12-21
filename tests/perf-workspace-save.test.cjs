const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { randomUUID } = require('node:crypto');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');

async function pane(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-turn-')), errors = [];
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const store = new WorkspaceStore(path.join(cwd, 'workspace.json'), { report: error => errors.push(error.message) });
  const { project } = store.add(cwd), id = store.addTerminal(project.id);
  store.expectCompletion(project.id);
  store.complete(project.id, 'previous');
  const spec = { owner: 'gui', agent: 'codex', projectId: project.id, terminalId: id, cwd, providerSessionId: randomUUID() };
  const deps = { store, adapterOf, nativeSpec: () => spec, nativeSpecs: new Map([[id, spec]]), sessions: new Map(), claudeRuntime: {},
    PromptQueue, CompletionWork, ActionLog: class {}, ConversationLog: class {}, bindDispatchInbox() {}, createNativeUsage: () => ({ apply() {} }),
    scheduleState() {}, broadcast() {}, send() {}, summarizeTask() {} };
  Object.assign(deps, createShellEvents(deps), createTurnActivity(deps));
  let stream;
  const codex = { create(runtime, receive) {
    stream = createEventStream(runtime, receive);
    return { snapshot: stream.snapshot, close() {}, resume() { stream.publish('session.state', { state: 'starting' }); } };
  } };
  const router = createRouter({ ...createNativeHost(deps).nativeRouterOptions(null, codex), settings: { get: () => ({}) } });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start(id, { agent: spec.agent, resume: true });
  const state = ({ project, record }) => [record.restore.interrupted, project.completionArmed, project.unread];
  const saved = () => state(new WorkspaceStore(store.filename).findTerminal(id));
  return { deps, store, spec: { ...spec, runtimeSessionId }, stream, saved, live: () => state(store.findTerminal(id)), errors };
}

test('a Codex turn saves once before publication, only an owner acknowledges and only a restore can also arm', async t => {
  for (const [origin, clientMessageId, armed, unread] of [['user', 'next', true, 0], ['automatic', 'restore', true, 1], ['automatic', 'background', false, 1]]) {
    const { deps, store, spec, stream, saved } = await pane(t);
    const snapshots = [], save = t.mock.method(store, 'save');
    deps.rememberNativeInput(spec, { clientMessageId: 'restore', text: '继续' }, 'system');
    deps.send = (_, event) => { if (event.type === 'turn.started') snapshots.push(saved()); };
    stream.turn('next');
    stream.publish('turn.started', { origin: 'user', clientMessageId }, { replay: true });
    stream.publish('session.state', { state: 'idle' });
    assert.equal(save.mock.callCount(), 0);
    stream.publish('turn.started', { origin, clientMessageId });
    stream.publish('turn.started', { origin, clientMessageId });
    assert.deepEqual([save.mock.callCount(), snapshots[0]], [1, [true, armed, unread]]);
  }
});

test('a failed write retains the restore retry without leaking the acknowledgment into it', async t => {
  const { store, stream, saved, live, errors } = await pane(t);
  const save = t.mock.method(store, 'save', () => { throw new Error('disk full'); });
  assert.throws(() => stream.publish('turn.started', { origin: 'user', clientMessageId: null }), /disk full/);
  assert.deepEqual([errors, live(), saved()], [['disk full'], [true, false, 1], [undefined, false, 1]]);
  save.mock.restore();
  store.flushRestore();
  assert.deepEqual(saved(), live());
});

test('a cross-CLI switch or recovery broadcasts once immediately with the new binding and reason', () => {
  const s = { nativeStructured: true, nativeRuntimeSessionId: 'runtime' }, views = [];
  const deps = { sessions: new Map([['pane', s]]), store: { findTerminal: () => ({}) }, scheduleState: assert.fail,
    bindRoleDelivery(session, _, thread) { session.roleDeliveryId = thread; },
    broadcast() { views.push([s.switchState.outcome, s.nativePathReason, s.roleDeliveryId]); } };
  Object.assign(deps, createShellEvents(deps));
  const { changed } = createNativeHost(deps).nativeRouterOptions();
  for (const outcome of ['switched', 'restored']) {
    changed('pane', { type: 'switch.updated', runtimeSessionId: 'runtime', providerSessionId: outcome, payload: { fromAgent: 'codex', outcome, reason: outcome } });
    assert.deepEqual(views.splice(0), [[outcome, outcome, outcome]]);
  }
});
