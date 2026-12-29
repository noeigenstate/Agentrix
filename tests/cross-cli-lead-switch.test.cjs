const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { validEvent, validHandoff } = require('../electron/features/native-session/validate.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { waitFor } = require('../scripts/wait.mjs');

const sdk = { agent: 'claude', path: 'api', model: 'claude-opus-4-6' };
const codex = { agent: 'codex', path: 'native', model: 'gpt-6.2-sol' };
const agy = { agent: 'agy', path: 'native', model: 'gemini-3.1-pro' };
const emptyDraft = { version: 0, text: '', images: [], undelivered: [] };
const ownerDraft = { version: 3, text: 'continue the refactor', images: ['data:image/png;base64,AA=='],
  undelivered: [{ clientMessageId: 'unsent', text: 'last comment' }] };
const name = target => target.agent + '/' + target.path;
const error = code => Object.assign(new Error(code), { code });

function fakeNative(spec, receive, fixture) {
  const api = createEventStream(spec, receive), record = { spec, api, closed: false, requests: [], sent: [], background: 0 };
  let stage;
  function state(value) { api.publish('session.state', { state: value, reason: null }); }
  async function open(resume) {
    const { agent, model, providerSessionId } = spec;
    stage = fixture.stages.get(agent);
    const id = resume ? stage?.returnedId ?? providerSessionId : agent + '-conversation-' + fixture.launches.length;
    fixture.launches.push({ agent, model, effort: spec.effort, fast: spec.fast, resume, suppliedId: providerSessionId, id,
      source: fixture.hosts.get('pane'), context: spec.context });
    state('starting');
    stage?.started?.resolve(record);
    if (stage?.hold) await stage.hold.promise;
    if (stage?.failure) throw error(stage.failure);
    api.provider(id);
    api.publish('routing.updated', { declared: { model }, effective: { model, effort: null, fast: null } });
    state('idle');
    return { providerSessionId: id };
  }
  let resumed = false;
  // As a real session has it: one that resumed nothing has no history to prepare, and says so when it was not told it may start afresh.
  const prepareResume = ({ allowFresh = false } = {}) => { if (!resumed && !allowFresh) throw error('resume_unavailable'); };
  Object.assign(record, { start: () => open(false), resume: () => { resumed = true; return open(true); }, prepareResume, state,
    snapshot: () => ({ ...api.snapshot(), requests: record.requests }), activity: () => ({ known: true, count: record.background }),
    readAccount: () => ({ kind: fixture.stages.get(spec.agent)?.account ?? 'subscription' }),
    interrupt(options) { record.interrupted = options; record.requests = []; state('idle'); },
    send(input) {
      record.sent.push(input);
      api.turn('turn-' + input.clientMessageId);
      api.publish('turn.started', { origin: 'user', clientMessageId: input.clientMessageId });
      state('running');
      return { status: 'delivered' };
    },
    close() {
      record.closed = true;
      fixture.order.push('close:' + spec.agent);
      stage?.hold?.reject(error('session_closed'));
      state('stopped');
    },
  });
  fixture.runtimes.push(record);
  return record;
}

function appShell(project, fixture) {
  const { hosts: sessions } = fixture, nativeSpecs = new Map();
  const host = spec => ({ ...spec, terminalId: 'pane', projectId: project.id, bootstrapFile: path.join(project.path, 'pane.json'),
    nativeRuntimeSessionId: spec.runtimeSessionId, status: 'codex', cliActive: true,
    completionWork: { tasks: new Map(), services: new Set(), changed() {} },
    promptQueue: { items: [], list() { return this.items; }, changed() {} } });
  const deps = { sessions, nativeSpecs, findProject: () => project, applyActivity() {}, scheduleState() {} };
  Object.assign(deps, createSwitchHost(deps));
  return { ...deps, host };
}

async function fixture(t, surface, switchOptions = {}, extra = {}, kind = 'local') {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cross-cli-engine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'project', kind, path: root };
  const handoff = { handoffFile: path.join(root, 'lead-handoff.md') };
  fs.writeFileSync(handoff.handoffFile, 'Open work: parser tests and review.');
  const f = { hosts: new Map(), launches: [], runtimes: [], stages: new Map(), order: [], events: [], handed: [] };
  const shell = appShell(project, f);
  const spec = { agent: surface.agent, owner: 'gui', kind, projectId: project.id, terminalId: 'pane', cwd: project.path,
    sessionId: 'original-pane', sessionKey: 'pane-key', controlCapability: 'pane-control', providerSessionId: null, model: surface.model };
  const provider = { create: (spec, emit) => fakeNative(spec, emit, f), facts: () => [], usage: { summary: () => ({}) },
    history: spec => f.history?.(spec) ?? [] };
  const router = createRouter({
    claude: provider, codex: provider, agy: provider, ...extra, settings: { get: () => ({}) }, switchOptions,
    resolveSpec: () => spec, chooseSwitchTarget: () => f.target, checkSwitchTarget: (...args) => f.preflight?.(...args),
    reserveLeadHandoff: () => ({ file: handoff.handoffFile }),
    reopenHistory: (...args) => f.openHistory(...args),
    async prepareHandoff(source, selected, options) {
      f.handed.push({ source, selected });
      return f.handoffOverride ? f.handoffOverride(source, selected, options) : handoff;
    },
    activateNative: shell.activateNative,
    emit(event) {
      assert.ok(validEvent(event), event.type);
      f.events.push(event);
      f.onEvent?.(event);
      if (event.type !== 'session.state' || event.payload.state !== 'starting') return;
      const { terminalId: id, runtimeSessionId } = event, nativeSpec = shell.nativeSpecs.get(id);
      if (!nativeSpec || f.hosts.get(id)?.nativeRuntimeSessionId === runtimeSessionId) return;
      const next = shell.host({ ...nativeSpec, runtimeSessionId, nativeStructured: true, nativeSpec });
      if (nativeSpec.switchHost) { shell.retainAgentState(next, nativeSpec.switchHost); delete nativeSpec.switchHost; }
      f.hosts.set(id, next);
    },
  });
  t.after(() => router.close());
  shell.nativeSpecs.set('pane', spec);
  await router.start('pane', { agent: surface.agent });
  return Object.assign(f, { shell, router, handoff, source: f.runtimes[0], original: f.hosts.get('pane'),
    state: () => router.switchState('pane'),
    route(next) { f.target = next; return router.reconcileLead(project.id, new Set(['pane'])); },
    observe() { router.observe('pane'); return router.settled(); },
    answer(value) {
      const id = router.snapshot('pane').runtimeSessionId, state = router.switchState('pane');
      return router.answer('pane', id, state.requestId || 'draft', typeof value === 'string'
        ? { switch: { changeId: state.changeId, requestId: state.requestId, action: value } }
        : { handoff: { changeId: state.changeId, draft: value || emptyDraft } });
    },
    async transfer(draft) {
      assert.equal(this.state().phase, 'preparing');
      assert.equal(this.answer(draft).accepted, true);
      await router.settled();
    },
  });
}

for (const from of [sdk, codex, agy]) for (const to of [sdk, codex, agy]) {
  if (from === to) continue;
  test(`${name(from)} can switch to ${name(to)} on the same pane without submitting a turn`, async t => {
    const f = await fixture(t, from);
    const crosses = from.agent !== to.agent, sourceId = f.launches[0].id;
    const calls = f.original.calls = { calls: new Map([['role-run', { id: 'role-run', dispatch: true }]]) };
    const queue = f.original.promptQueue;
    f.source.api.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'source-only' } }, { itemId: 'original-message' });
    await f.route(to);
    assert.equal(f.state().phase, 'preparing');
    assert.equal(f.hosts.get('pane'), f.original);
    assert.equal(f.source.closed, false);
    await f.transfer(ownerDraft);
    const state = f.state(), opened = f.launches.at(-1), active = f.hosts.get('pane');
    assert.equal(state.outcome, 'switched'); assert.equal(state.current, to.path);
    assert.equal(active.agent, to.agent);
    assert.equal(f.source.closed, true);
    assert.equal(active.sessionKey, f.original.sessionKey);
    assert.equal(active.controlCapability, f.original.controlCapability);
    assert.equal(active.calls, calls); assert.equal(active.promptQueue, queue);
    const snapshot = f.router.snapshot('pane');
    assert.deepEqual(snapshot.handoff.draft, ownerDraft);
    assert.equal(f.runtimes.flatMap(runtime => runtime.sent).length, 0);
    assert.ok(f.events.every(event => event.type !== 'turn.started'));
    assert.equal(opened.source, f.original);
    assert.equal(opened.resume, !crosses);
    if (!crosses) { assert.equal(opened.suppliedId, sourceId); return; }
    assert.deepEqual(state.previousSession, { agent: from.agent, providerSessionId: sourceId });
    assert.deepEqual([state.fromAgent, state.toAgent, state.toModel], [from.agent, to.agent, to.model]);
    assert.deepEqual(f.handed.map(({ selected }) => selected), [to]);
    assert.ok(snapshot.events.every(event => event.itemId !== 'original-message'));
    assert.equal(opened.suppliedId, null); assert.equal(opened.model, to.model);
    assert.ok(opened.context.includes(f.handoff.handoffFile.replace(/\\/g, '/')));
  });
}

test('a lead moved to Claude Code opens a new conversation in its real session, on its own sign-in, before any message is sent', async t => {
  const directory = fs.mkdtempSync(path.join(path.resolve(__dirname, '../.test-output'), 'cross-cli-claude-')), fake = fakeSdk({ preflightSource: 'oauth' });
  const claude = createClaudeRuntime({ directory, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => false } });
  t.after(async () => { await claude.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const f = await fixture(t, agy, {}, { claude });
  await f.route(sdk);
  assert.equal(f.state().phase, 'preparing', f.state().cause);
  await f.transfer(emptyDraft);
  assert.deepEqual([f.state().outcome, f.state().cause], ['switched', undefined]);
  assert.equal(f.hosts.get('pane').agent, 'claude');
  assert.equal(fake.calls.length, 1, 'the conversation was opened to be ready');
  assert.equal(fake.calls[0].options.resume, undefined, 'and resumes nothing');
  assert.equal(fake.inputs.length, 0);
  assert.equal(f.router.snapshot('pane').state, 'idle');
});

test('an SSH lead moves to the seat’s CLI at idle and its new process gets the switch handoff on the server before the commit', async t => {
  const sent = [];
  let refuse = false;
  const sendSwitchHandoff = async (spec, file) => {
    if (refuse) throw new Error('channel closed');
    sent.push({ runtimeSessionId: spec.runtimeSessionId, takeover: spec.takeover, text: fs.readFileSync(file, 'utf8') });
  };
  const f = await fixture(t, sdk, {}, { sendSwitchHandoff }, 'ssh');
  await f.route(codex);
  await f.transfer(emptyDraft);
  const state = f.state(), opened = f.runtimes.at(-1);
  assert.equal(state.outcome, 'switched');
  assert.equal(f.hosts.get('pane').agent, 'codex');
  assert.deepEqual(sent, [{ runtimeSessionId: opened.spec.runtimeSessionId, takeover: { fromAgent: 'claude', fromModel: sdk.model },
    text: 'Open work: parser tests and review.' }]);
  // A handoff that cannot reach the server keeps the lead where it was, as a local handoff that cannot be written does.
  refuse = true;
  await f.route(sdk);
  await f.transfer(emptyDraft);
  assert.equal(f.state().outcome, 'failed');
  assert.match(f.state().reason, /无法保存交接文件，已保留原会话/);
  assert.equal(f.hosts.get('pane').agent, 'codex');
});

test('an SSH reconnect keeps its lead change across a save in another project', async t => {
  const f = await fixture(t, codex, {}, { reconnectOptions: { delays: [0] }, sendSwitchHandoff() {} }, 'ssh');
  const started = Promise.withResolvers(), hold = Promise.withResolvers(), project = f.shell.findProject();
  const presentation = createSessionPresentation({ ...f.shell, nativeSessions: f.router, adapterOf: () => null, report: assert.fail,
    store: { projects: [project, { id: 'other', kind: 'ssh' }] }, routing: { seatsInfo: () => ({ leadAgent: f.target.agent }) } });
  f.stages.set('codex', { started, hold });
  f.source.state('disconnected');
  await started.promise;
  f.target = agy;
  presentation.refreshRoutingNotes(new Set([project.id]), project.id);
  presentation.refreshRoutingNotes(new Set(), 'other');
  hold.resolve();
  await f.router.settled();
  assert.deepEqual(f.launches.map(run => run.agent), ['codex', 'codex', 'agy']);
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
});

test('a lead moved to another CLI starts with the seat’s model, effort and speed', async t => {
  const f = await fixture(t, agy);
  await f.route({ ...codex, effort: 'high', fast: true });
  const { model, effort, fast } = f.launches.at(-1);
  assert.deepEqual({ model, effort, fast }, { model: codex.model, effort: 'high', fast: true });
});

test('a lead taking over an SSH pane keeps the conversation scope and its pending verification', async t => {
  const f = await fixture(t, agy, {}, { sendSwitchHandoff() {} }, 'ssh');
  Object.assign(f.source.spec, { leadScope: 'original', leadScopePending: true });
  await f.route(codex);
  await f.transfer();
  const { leadScope, leadScopePending } = f.hosts.get('pane').nativeSpec;
  assert.deepEqual([f.state().outcome, leadScope, leadScopePending], ['switched', 'original', true]);
});

test('saving interrupts immediately even when replying, permissions and queued input each hold the cross-CLI handoff', async t => {
  const markers = [], f = await fixture(t, codex, {}, { saveInterrupted: (_, value) => markers.push(value) });
  const id = f.original.nativeRuntimeSessionId;
  f.source.state('waiting');
  f.source.api.publish('request.opened', { requestId: 'approval' });
  f.source.api.publish('input.receipt', { clientMessageId: 'unsent', status: 'queued' });
  const switching = f.route(agy);
  assert.deepEqual(f.source.interrupted, { keepQueue: false });
  assert.equal(f.router.answer('pane', id, 'approval', { decision: 'allow' }).accepted, false);
  f.source.api.publish('turn.completed', { status: 'completed' });
  await switching;
  assert.equal(f.events.findLast(e => e.type === 'request.resolved').payload.resolution, 'cancelled');
  assert.deepEqual([markers.at(-1), f.events.findLast(e => e.type === 'turn.completed').payload.status], [false, 'interrupted']);
  await f.transfer(ownerDraft);
  assert.deepEqual(f.router.snapshot('pane').handoff.draft.undelivered, ownerDraft.undelivered);
});

test('a prewarmed process that exits during the old turn is replaced without sending either process a message', async t => {
  const f = await fixture(t, codex);
  f.source.state('running');
  await f.route(agy);
  const warm = f.runtimes.at(-1);
  assert.equal(warm.spec.agent, 'agy');
  warm.state('disconnected');
  await f.router.settled();
  const replacement = f.runtimes.at(-1);
  assert.notEqual(replacement, warm);
  assert.equal(replacement.spec.agent, 'agy');
  assert.equal(warm.closed, true);
  assert.equal(f.state().phase, 'preparing');
  await f.transfer(ownerDraft);
  assert.equal(f.state().outcome, 'switched');
  assert.deepEqual(f.runtimes.map(run => run.sent), [[], [], []]);
});

for (const failure of ['process_exited', 'rpc_timeout']) test(`a ${failure} during startup allows one fresh prewarm`, async t => {
  const f = await fixture(t, codex);
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('agy', { started, hold });
  const routing = f.route(agy), first = await started.promise;
  f.stages.delete('agy');
  hold.reject(error(failure));
  await routing;
  assert.equal(f.state().phase, 'preparing');
  assert.equal(f.runtimes.length, 3);
  assert.equal(first.closed, true);
  assert.equal(f.source.closed, false);
  assert.equal(f.hosts.get('pane'), f.original);
  await f.transfer(ownerDraft);
  assert.equal(f.state().outcome, 'switched');
});

async function pendingThread(f) {
  const started = Promise.withResolvers(), hold = Promise.withResolvers(), read = Promise.withResolvers();
  f.handoffOverride = () => ({ ...f.handoff, isCurrent() { read.resolve(); return true; } });
  f.stages.set('codex', { started, hold });
  const routing = f.route(codex), target = await started.promise;
  await read.promise;
  return { routing, target, hold };
}

test('a slow thread creation has its own deadline after initialization and commits once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, agy), { routing, target, hold } = await pendingThread(f);
  t.mock.timers.tick(25000);
  target.api.provider(f.launches.at(-1).id);
  t.mock.timers.tick(12000);
  hold.resolve();
  await routing;
  await f.transfer();
  assert.deepEqual([f.state().outcome, f.runtimes.length, target.closed], ['switched', 2, false]);
});

for (const code of ['rpc_timeout', 'process_exited', 'write_failed']) test(`a switch cannot repeat a thread start after ${code} with a lost reply`, async t => {
  const f = await fixture(t, agy), started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('codex', { started, hold });
  const routing = f.route(codex), target = await started.promise;
  if (code !== 'rpc_timeout') target.state('disconnected');
  hold.reject(Object.assign(error(code), { uncertain: true, method: 'thread/start' }));
  await routing;
  assert.deepEqual([f.state().outcome, f.state().cause, f.runtimes.length, f.source.closed], ['failed', code, 2, false]);
});

test('a second startup exit fails with switch_target_exited and a retry on the untouched source', async t => {
  const f = await fixture(t, codex);
  f.stages.set('agy', { failure: 'process_exited' });
  await f.route(agy);
  const failed = f.state();
  assert.equal(failed.phase, 'stable');
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.cause, 'switch_target_exited');
  assert.ok(failed.requestId);
  assert.equal(f.hosts.get('pane'), f.original);
  assert.equal(f.source.closed, false);
  assert.deepEqual(f.runtimes.slice(1).map(run => run.closed), [true, true]);
  assert.deepEqual(f.runtimes.flatMap(run => run.sent), []);
});

test('two disconnects during a pending handshake clean up both targets without waiting for the deadline', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, codex);
  const stage = () => ({ started: Promise.withResolvers(), hold: Promise.withResolvers() });
  const first = stage(), second = stage();
  f.stages.set('agy', first);
  const routing = f.route(agy);
  const warm = await first.started.promise;
  f.stages.set('agy', second);
  warm.state('disconnected');
  const retried = await second.started.promise;
  assert.equal(warm.closed, true);
  retried.state('disconnected');
  await routing;
  assert.equal(retried.closed, true);
  assert.equal(f.state().cause, 'switch_target_exited');
  assert.ok(f.state().requestId);
  assert.equal(f.hosts.get('pane'), f.original);
  assert.equal(f.source.closed, false);
});

test('startup failure is shown on the still-running source and a new save disposes the previous warm target', async t => {
  const f = await fixture(t, codex);
  f.source.state('running');
  f.stages.set('agy', { failure: 'agy_auth_required' });
  await f.route(agy);
  assert.equal(f.state().cause, 'agy_auth_required');
  assert.equal(f.source.snapshot().state, 'idle');
  f.stages.delete('agy');
  await f.route(agy);
  const warm = f.runtimes.at(-1);
  const changed = { ...agy, model: 'gemini-3-flash' };
  await f.route(changed);
  assert.equal(warm.closed, true);
  assert.equal(f.runtimes.at(-1).spec.model, changed.model);
  const latest = f.runtimes.at(-1);
  await f.route(null);
  assert.equal(latest.closed, true);
  assert.equal(f.source.closed, false);
  assert.equal(f.handed.at(-1).selected.model, changed.model);
});

async function busyClaude(t, options) {
  const f = await fixture(t, sdk, options);
  await f.router.send('pane', f.original.nativeRuntimeSessionId, { clientMessageId: 'held', text: 'hold this turn' }, 'owner');
  // The SDK acknowledges the interrupt but the turn's final result never arrives.
  f.source.interrupt = async () => {};
  return f;
}

test('a failed lead switch resumes the closed busy Claude conversation for new input and retry', async t => {
  const f = await busyClaude(t);
  f.stages.set('agy', { failure: 'agy_auth_required' });
  await f.route(agy);
  const { state, runtimeSessionId, switchState } = f.router.snapshot('pane');
  assert.deepEqual([f.source.closed, state, switchState.outcome, switchState.cause], [true, 'idle', 'failed', 'agy_auth_required']);
  assert.partialDeepStrictEqual(f.launches.at(-1), { agent: 'claude', resume: true, suppliedId: f.launches[0].id });
  assert.notEqual(runtimeSessionId, f.original.nativeRuntimeSessionId);
  const input = { clientMessageId: 'next', text: 'continue' };
  assert.equal((await f.router.send('pane', runtimeSessionId, input, 'owner')).status, 'delivered');
  assert.deepEqual(f.runtimes.at(-1).sent, [input]);
  await f.router.reconcile();
  f.stages.delete('agy');
  assert.equal(f.answer('retry').accepted, true);
  await f.router.settled();
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
});

test('a closed source whose resume also fails disconnects and can be reopened manually', async t => {
  const f = await busyClaude(t);
  f.preflight = () => { throw error('cli_not_installed'); };
  f.stages.set('claude', { failure: 'resume_unavailable' });
  await f.route(agy);
  assert.deepEqual([f.router.snapshot('pane').state, f.state().outcome, f.state().requestId], ['disconnected', 'stopped', null]);
  assert.match(f.state().reason, /原会话恢复失败/);
  f.stages.clear();
  await f.router.start('pane', { agent: 'claude', resume: true, sessionId: f.launches[0].id });
  assert.equal(f.router.snapshot('pane').state, 'idle');
});

async function restoringClaude(t) {
  const f = await busyClaude(t), started = Promise.withResolvers();
  f.stages.set('agy', { failure: 'agy_auth_required' });
  f.stages.set('claude', { started, hold: Promise.withResolvers() });
  const pending = f.route(agy), opening = await started.promise;
  f.stages.clear();
  return { ...f, pending, opening, resume: { agent: sdk.agent, resume: true, sessionId: f.launches[0].id } };
}

for (const fault of ['rejection', 'wrong conversation']) test('a model save during rollback disconnects on ' + fault, async t => {
  const f = await restoringClaude(t);
  f.stages.set('claude', fault === 'rejection' ? { failure: 'resume_unavailable' } : { returnedId: 'different' });
  await assert.rejects(f.router.applyRouting('pane', { model: 'later' }), /resume_unavailable/);
  await f.pending;
  f.opening.state('idle');
  const { state, switchState, runtimeSessionId } = f.router.snapshot('pane');
  assert.deepEqual([state, switchState.outcome, switchState.toModel], ['disconnected', 'stopped', 'later']);
  await assert.rejects(f.router.send('pane', runtimeSessionId, { clientMessageId: 'next', text: 'next' }, 'owner'), /请先重新连接/);
  f.stages.clear();
  await f.router.start('pane', f.resume);
  assert.equal(f.router.snapshot('pane').state, 'idle');
});

test('a rollback that cannot stop keeps the conversation isolated in every pane until explicitly stopped', async t => {
  const f = await restoringClaude(t);
  f.opening.close = () => { throw error('process_stop_timeout'); };
  await assert.rejects(f.router.applyRouting('pane', { model: 'later' }), { code: 'process_stop_timeout' });
  await f.pending;
  await assert.rejects(f.router.start('pane', f.resume), { code: 'process_stop_timeout' });
  await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  await f.router.stop('pane', f.original.nativeRuntimeSessionId);
  await f.router.start('other', f.resume);
});

async function timedOutRollback(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = Promise.withResolvers(), exit = Promise.withResolvers();
  t.after(() => exit.resolve());
  const f = await restoringClaude(t);
  const close = f.opening.close;
  f.opening.close = () => { closing.resolve(); return exit.promise.then(close); };
  const changed = f.router.applyRouting('pane', { model: 'later' });
  await closing.promise;
  t.mock.timers.tick(5000);
  await assert.rejects(changed, { code: 'process_stop_timeout' });
  return { ...f, exit: exit.resolve };
}

test('after a late rollback exit its own pane opens the conversation again, and another only once that pane is forgotten', async t => {
  const f = await timedOutRollback(t);
  f.exit();
  await f.pending;
  await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  await f.router.start('pane', f.resume);
  await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  await f.router.forget('pane');
  await f.router.start('other', f.resume);
});

for (const action of ['forget', 'stop']) test(action + ' after a rollback timeout keeps the conversation reserved until the process exits', async t => {
  const f = await timedOutRollback(t);
  await f.pending;
  await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  const finished = f.router[action]('pane', f.original.nativeRuntimeSessionId).then(() => f.opening.closed);
  await f.router.settled();
  await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  f.exit();
  assert.equal(await finished, true);
  await f.router.start('other', f.resume);
});

test('a model save replacing a rollback holds the original conversation before and after commit', async t => {
  const f = await restoringClaude(t), started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('claude', { started, hold });
  const latest = f.router.applyRouting('pane', { model: 'latest' });
  await started.promise;
  f.stages.clear();
  try { await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/); }
  finally { hold.resolve(); await Promise.all([f.pending, latest]); }
  await f.router.forget('other');
  await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  assert.deepEqual([f.router.snapshot('pane').state, f.state().outcome], ['idle', 'switched']);
});

for (const action of ['forget', 'stop']) test(action + ' waits for the cancelled rollback to release its conversation before reopening', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await restoringClaude(t), closing = Promise.withResolvers(), exit = Promise.withResolvers();
  const close = f.opening.close;
  f.opening.close = () => { closing.resolve(); return exit.promise.then(close); };
  const finished = f.router[action]('pane', f.original.nativeRuntimeSessionId).then(() => f.opening.closed);
  await closing.promise;
  try {
    if (action === 'forget') {
      t.mock.timers.tick(5001);
      await f.pending;
    }
    await assert.rejects(f.router.start('other', f.resume), /正在其他终端运行/);
  } finally { exit.resolve(); }
  assert.equal(await finished, true);
  await f.router.start('pane', f.resume);
  await f.pending;
  assert.equal(f.router.snapshot('pane').state, 'idle');
});

test('a draft timeout after a forced stop also restores the original lead', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await busyClaude(t, { handoffTimeoutMs: 15 });
  await f.route(agy);
  t.mock.timers.tick(15);
  await f.router.settled();
  assert.deepEqual([f.state().cause, f.router.snapshot('pane').state, f.launches.at(-1).suppliedId], ['draft_handoff_timeout', 'idle', f.launches[0].id]);
});

test('while the destination warms no input enters the busy source: the owner’s waits for the destination, a system one is refused', async t => {
  const f = await fixture(t, codex, {}, { ownerPermissions: () => 'ask' });
  f.source.state('running');
  const moving = f.route(agy);
  const input = { clientMessageId: 'another-owner-message', text: 'Keep this next request on the original CLI.' };
  const sending = f.router.send('pane', f.original.nativeRuntimeSessionId, { ...input, shown: { agent: 'agy', permissions: 'ask' } }, 'owner');
  const wake = await f.router.send('pane', f.original.nativeRuntimeSessionId, { ...input, clientMessageId: 'system' }, 'system');
  await moving;
  assert.deepEqual([wake.reason, f.source.sent], ['switch_in_progress', []]);
  await f.transfer();
  assert.deepEqual([(await sending).status, f.source.sent, f.runtimes.at(-1).sent.map(sent => sent.text)], ['delivered', [], [input.text]]);
});

test('a ready replacement waits for the old native process to exit before accepting input', async t => {
  const f = await fixture(t, codex), release = Promise.withResolvers(), closing = Promise.withResolvers();
  const close = f.source.close;
  f.source.close = () => { closing.resolve(); return release.promise.then(close); };
  await f.route(agy);
  const switching = f.transfer();
  try {
    await closing.promise;
    assert.deepEqual([f.state().phase, f.hosts.get('pane').agent], ['switching', 'codex']);
  } finally {
    release.resolve();
    await switching;
  }
  assert.deepEqual([f.source.closed, f.state().outcome], [true, 'switched']);
});

test('a failed process close cannot commit a ready target', async t => {
  const f = await fixture(t, codex);
  f.source.close = () => { throw error('process_stop_timeout'); };
  await f.route(agy);
  await f.transfer(ownerDraft);
  assert.deepEqual([f.state().cause, f.hosts.get('pane').agent, f.runtimes.at(-1).closed], ['process_stop_timeout', 'codex', true]);
  assert.deepEqual(f.router.snapshot('pane').handoff.draft, ownerDraft);
  const resume = { agent: codex.agent, resume: true, sessionId: f.launches[0].id };
  await assert.rejects(f.router.start('other', resume), /正在其他终端运行/);
  await assert.rejects(f.router.forget('pane'), { code: 'process_stop_timeout' });
  await f.router.start('other', resume);
});

for (const recovery of ['auto reconnect', '/new', 'model fallback']) test('a failed close during ' + recovery + ' blocks another model and input', async t => {
  // Only a pane the owner is looking at reconnects by itself.
  const fresh = recovery === '/new', reconnect = recovery === 'auto reconnect';
  const f = await fixture(t, agy, {}, { isFocused: () => reconnect }), started = Promise.withResolvers(), id = f.original.nativeRuntimeSessionId;
  f.stages.set(agy.agent, { started, hold: Promise.withResolvers() });
  const pending = fresh ? f.router.newConversation('pane', id) : reconnect ? f.source.state('disconnected') : f.router.applyRouting('pane', { model: 'B' });
  const opening = await started.promise;
  f.stages.clear();
  (fresh ? f.source : opening).close = () => { throw error('process_stop_timeout'); };
  const latest = f.router.applyRouting('pane', { model: 'C' });
  if (reconnect) {
    await latest;
    await f.router.settled();
  } else {
    await assert.rejects(fresh ? pending : latest, { code: 'process_stop_timeout' });
    await (fresh ? latest : pending);
  }
  const sent = await f.router.send('pane', id, { clientMessageId: 'held', text: 'wait' }, 'system');
  assert.deepEqual([f.state().cause, f.launches.length, sent.status], ['process_stop_timeout', 2, 'rejected']);
  await assert.rejects(f.router.applyRouting('pane', { model: 'D' }), { code: 'process_stop_timeout' });
});

test('a save during /new cleanup cannot open input on the committed binding if the original process fails to exit', async t => {
  const f = await fixture(t, codex), closing = Promise.withResolvers(), exit = Promise.withResolvers();
  f.source.close = () => { closing.resolve(); return exit.promise; };
  const fresh = f.router.newConversation('pane', f.original.nativeRuntimeSessionId);
  await closing.promise;
  await f.router.applyRouting('pane', { model: 'B' });
  exit.reject(error('process_stop_timeout'));
  await assert.rejects(fresh, { code: 'process_stop_timeout' });
  const sent = await f.router.send('pane', f.router.snapshot('pane').runtimeSessionId, { clientMessageId: 'held', text: 'next' }, 'owner');
  assert.deepEqual([f.launches.length, sent.status], [2, 'rejected']);
});

test('a record read overlaps the replacement startup while the source stays quiet', async t => {
  const f = await fixture(t, codex), read = Promise.withResolvers(), done = Promise.withResolvers(), start = Promise.withResolvers();
  f.handoffOverride = () => { read.resolve(); return done.promise; };
  f.stages.set('agy', { started: start });
  const moving = f.route(agy);
  await Promise.all([read.promise, start.promise]);
  assert.equal(f.source.snapshot().state, 'idle');
  assert.deepEqual(f.source.sent, []);
  assert.equal(f.state().requestId, null);
  done.resolve(f.handoff);
  await moving;
  await f.transfer();
  assert.deepEqual(f.runtimes.flatMap(run => run.sent), []);
});
for (const fault of ['timeout', 'reject', 'empty', 'unreadable', 'blank']) test(`a ${fault} handoff stops before retiring the source`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, codex, { prepareHandoffTimeoutMs: 12 });
  const started = Promise.withResolvers(), completion = Promise.withResolvers();
  f.handoffOverride = () => {
    started.resolve();
    if (fault === 'timeout') return completion.promise;
    if (fault === 'reject') throw error('synthetic_handoff_error');
    if (fault === 'empty') return null;
    if (fault === 'blank') fs.writeFileSync(f.handoff.handoffFile, '\uFEFF \n');
    else fs.unlinkSync(f.handoff.handoffFile);
    return f.handoff;
  };
  const pending = f.route(agy);
  await started.promise;
  if (fault === 'timeout') t.mock.timers.tick(12);
  await pending;
  if (['blank', 'unreadable'].includes(fault)) await f.transfer(ownerDraft);
  assert.equal(f.state().outcome, 'failed');
  assert.equal(f.state().cause, 'handoff_file_unavailable');
  assert.equal(f.source.closed, false);
  assert.ok(f.runtimes.slice(1).every(run => run.closed));
  if (['blank', 'unreadable'].includes(fault)) {
    const send = clientMessageId => f.router.send('pane', f.source.spec.runtimeSessionId,
      { clientMessageId, text: ownerDraft.text, images: ownerDraft.images }, 'owner');
    const reject = t.mock.method(f.source, 'send', () => ({ status: 'rejected' }));
    await send('refused');
    assert.deepEqual(f.router.snapshot('pane').handoff.draft, ownerDraft);
    reject.mock.restore();
    assert.equal((await send('accepted')).status, 'delivered');
    assert.equal(f.router.snapshot('pane').handoff, null);
  }
  completion.resolve(f.handoff);
});

test('background work appearing during handoff does not defer an explicit lead save', async t => {
  const f = await fixture(t, codex);
  f.handoffOverride = () => {
    f.source.background = 2;
    return f.handoff;
  };
  await f.route(agy);
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
});
test('a background helper that asks while the lead moves is denied and the owner told; after a failed move its next request has its card', async t => {
  const f = await fixture(t, sdk), asked = Promise.withResolvers(), answers = [];
  f.source.background = 1;
  f.source.answer = (requestId, answer) => { answers.push([requestId, answer]); asked.resolve(); };
  f.stages.set('codex', { failure: 'codex_start_failed' });
  const hold = Promise.withResolvers();
  f.preflight = () => hold.promise;
  const switching = f.route(codex);
  assert.notEqual(f.state().phase, 'stable');
  f.source.api.publish('request.opened', { requestId: 'helper', title: '它要运行命令' });
  assert.deepEqual(answers, [], 'the runtime finishes opening the request first');
  await asked.promise; await waitFor(() => f.events.some(e => e.type === 'error'), 'the owner is told');
  assert.deepEqual(answers, [['helper', { decision: 'deny', reason: 'lead-moving' }]]);
  const opened = () => f.events.filter(e => e.type === 'request.opened').map(e => e.payload.requestId);
  assert.deepEqual([opened(), f.events.findLast(e => e.type === 'error').payload.message], [[], '换总指挥期间已自动拒绝：它要运行命令']);
  hold.reject(error('native_cli_required'));
  await switching; await f.router.settled();
  assert.deepEqual([f.state().phase, f.state().outcome], ['stable', 'failed']);
  f.source.api.publish('request.opened', { requestId: 'later', title: 'Bash' });
  assert.deepEqual([opened(), answers.length], [['later'], 1]);
});
for (const end of ['failed', 'cancelled']) test(`after a ${end} lead move the session’s own events are its own again, and a model change with only background work holds its request`, async t => {
  const f = await fixture(t, sdk), change = Promise.withResolvers(), answers = [];
  f.source.background = 1;
  Object.assign(f.source, { answer: (...answer) => { answers.push(answer); }, onlyBackground: () => true, applyRouting: () => change.promise });
  if (end === 'failed') f.preflight = () => { throw error('native_cli_required'); };
  await f.route(codex);
  if (end === 'cancelled') await f.route(sdk);
  await f.router.settled();
  assert.deepEqual([f.state().phase, f.source.closed], ['stable', false]);
  const of = type => f.events.filter(event => event.type === type).map(event => event.payload);
  f.source.api.turn('own-turn');
  f.source.api.publish('turn.started', { origin: 'automatic', clientMessageId: null });
  f.source.api.publish('turn.completed', { status: 'completed' });
  assert.deepEqual([of('turn.started').length, of('turn.completed').at(-1)?.status], [1, 'completed']);
  const changing = f.router.applyRouting('pane', { model: 'claude-sonnet-4-5' });
  await waitFor(() => f.state().phase === 'switching', 'the change runs');
  f.source.api.publish('request.opened', { requestId: 'helper', title: '它要运行命令' });
  change.resolve({}); await changing; await f.router.settled();
  assert.deepEqual([of('request.opened').map(row => row.requestId), answers, of('error')], [['helper'], [], []]);
});
test('a model change that takes the place of a lead move leaves background work its request', async t => {
  const f = await fixture(t, sdk), hold = Promise.withResolvers(), change = Promise.withResolvers();
  f.source.background = 1;
  Object.assign(f.source, { answer: () => assert.fail('nothing is denied'), onlyBackground: () => true, applyRouting: () => change.promise });
  f.preflight = () => hold.promise;
  void f.route(codex);
  await waitFor(() => f.state()?.phase !== 'stable', 'the lead moves');
  const changing = f.router.applyRouting('pane', { model: 'claude-sonnet-4-5' });
  await waitFor(() => f.state().phase === 'switching', 'the change runs');
  f.source.api.publish('request.opened', { requestId: 'helper', title: '它要运行命令' });
  change.resolve({}); hold.resolve(); await changing; await f.router.settled();
  assert.deepEqual(f.events.filter(event => event.type === 'request.opened').map(event => event.payload.requestId), ['helper']);
});
test('a known missing CLI fails before the handoff runs', async t => {
  const f = await fixture(t, codex);
  f.preflight = () => { throw error('cli_not_installed'); };
  await f.route(agy);
  assert.equal(f.state().outcome, 'failed');
  assert.equal(f.state().cause, 'cli_not_installed');
  assert.match(f.state().reason, /未安装/);
  assert.equal(f.handed.length, 0);
  assert.equal(f.source.closed, false);
});

for (const failure of ['agy_auth_required', 'agy_cli_required']) test(`prewarm failure ${failure} keeps the source and only another routing save retries`, async t => {
  const f = await fixture(t, codex);
  f.stages.set('agy', { failure });
  await f.route(agy);
  assert.equal(f.state().outcome, 'failed'); assert.equal(f.state().cause, failure);
  assert.equal(f.hosts.get('pane'), f.original);
  assert.equal(f.source.closed, false);
  assert.equal(f.runtimes[1].closed, true);
  assert.equal(f.router.snapshot('pane').handoff ?? null, null);
  await f.observe(); await f.router.reconcile(true);
  assert.equal(f.runtimes.length, 2);
  f.stages.delete('agy');
  await f.route(agy); await f.transfer(ownerDraft);
  assert.equal(f.state().outcome, 'switched');
  assert.equal(f.state().cause, undefined);
});

test('Codex account preflight detects an unsigned-in session without submitting a turn', async t => {
  const f = await fixture(t, agy);
  f.stages.set('codex', { account: 'none' });
  await f.route(codex);
  assert.equal(f.state().cause, 'codex_auth_required');
  assert.equal(f.runtimes.at(-1).closed, true);
  assert.deepEqual(f.runtimes.flatMap(record => record.sent), []);
  assert.equal(f.hosts.get('pane'), f.original);
});

test('Antigravity startup checks login without an extra history process', async t => {
  const f = await fixture(t, codex);
  f.source.state('running');
  f.history = () => assert.fail('the staged process checks login');
  f.stages.set('agy', { failure: 'agy_auth_required' });
  await f.route(agy);
  assert.equal(f.state().cause, 'agy_auth_required');
  assert.ok(f.source.interrupted);
  assert.equal(f.source.closed, false);
});
test('a failed Antigravity switch can be retried only on the same pane, binding and change', async t => {
  const f = await fixture(t, codex), binding = f.router.snapshot('pane').runtimeSessionId;
  f.stages.set('agy', { failure: 'agy_auth_required' });
  await f.route(agy);
  const failure = f.state();
  const answer = { switch: { changeId: failure.changeId, requestId: failure.requestId, action: 'retry' } };
  assert.ok(failure.requestId);
  assert.equal(f.router.answer('pane', 'another-session', failure.requestId, answer).accepted, false);
  f.stages.delete('agy');
  assert.equal(f.answer('retry').accepted, true);
  assert.equal(f.router.answer('pane', binding, failure.requestId, answer).accepted, false);
  await f.router.settled();
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
  assert.ok(f.handed.length >= 1);
});

test('the preflight of a move to Claude has the saved key checked and refuses nothing for it; a CLI that is not installed stops it', async () => {
  let checked = 0, installed = true;
  const deps = { agents: { getState: () => ({ claude: { installed }, codex: { installed: true } }) }, claudeRuntime: { checkKey: async () => { checked++; } } };
  const host = createHostInputs(deps), local = { spec: { kind: 'local' } };
  // What the check saw is the runtime's to act on: a key that is refused or cannot pay starts the lead on the sign-in.
  await host.checkLeadSwitch(local, sdk);
  assert.equal(checked, 1);
  await host.checkLeadSwitch(local, codex);
  assert.equal(checked, 1, 'only Claude has a key to check');
  installed = false;
  assert.throws(() => host.checkLeadSwitch(local, sdk), /cli_not_installed/);
  // An SSH lead moves to the server's CLI on the server's sign-in: this computer's CLIs and key are no fact of it.
  assert.equal(host.checkLeadSwitch({ spec: { kind: 'ssh' } }, sdk), undefined);
  assert.equal(checked, 1);
});

test('a stalled native handshake reaps only the staged runtime', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, agy, { nativeReadyTimeoutMs: 19 });
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('codex', { started, hold });
  const pending = f.route(codex);
  const staged = await started.promise;
  const retried = Promise.withResolvers();
  f.stages.set('codex', { started: retried, hold: Promise.withResolvers() });
  t.mock.timers.tick(19);
  const second = await retried.promise;
  t.mock.timers.tick(19);
  await pending;
  assert.equal(f.state().cause, 'native_ready_timeout');
  assert.equal(staged.closed, true);
  assert.equal(second.closed, true);
  assert.equal(f.source.closed, false);
});

test('an explicit handshake deadline cannot start a second thread when closing interrupts a written request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, agy, { nativeReadyTimeoutMs: 35000 });
  const { routing, target, hold } = await pendingThread(f);
  const close = target.close;
  target.close = () => {
    hold.reject(Object.assign(error('closed'), { method: 'thread/start', stage: 'thread_start', uncertain: true }));
    close();
  };
  t.mock.timers.tick(35000);
  await routing;
  assert.deepEqual([f.state().cause, f.runtimes.length, target.closed, f.source.closed], ['native_ready_timeout', 2, true, false]);
});

for (const latest of [agy, sdk]) test(`a stale prewarm is stopped when routing changes to ${name(latest)}`, async t => {
  const f = await fixture(t, sdk);
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('codex', { started, hold });
  const warming = f.route(codex), obsolete = await started.promise;
  await f.route(latest); await warming;
  assert.equal(obsolete.closed, true);
  assert.equal(f.hosts.get('pane'), f.original);
  if (latest === sdk) {
    assert.equal(f.state().phase, 'stable'); assert.equal(f.state().outcome, undefined);
    return;
  }
  await f.transfer(ownerDraft);
  assert.equal(f.state().toAgent, 'agy'); assert.equal(f.state().outcome, 'switched');
  assert.ok(f.events.every(event => event.provider !== 'codex' || event.type !== 'path.changed'));
});

test('changing the seat invalidates a record read already in flight', async t => {
  const f = await fixture(t, sdk), read = Promise.withResolvers(), done = Promise.withResolvers();
  f.handoffOverride = (_source, target, { current }) => {
    if (target.agent !== 'codex') return f.handoff;
    read.resolve(current);
    return done.promise;
  };
  const first = f.route(codex), current = await read.promise;
  const latest = f.route(agy);
  await Promise.resolve();
  done.resolve(f.handoff);
  await Promise.all([first, latest]);
  assert.equal(current(), false);
  assert.ok(f.runtimes.filter(run => run.spec.agent === 'codex').every(run => run.closed));
  await f.transfer();
  assert.equal(f.state().toAgent, 'agy');
});
test('a late busy report during prewarm cannot hold a ready replacement', async t => {
  const f = await fixture(t, codex);
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('agy', { started, hold });
  const warming = f.route(agy);
  const staged = await started.promise;
  f.source.state('running');
  hold.resolve();
  await warming;
  assert.equal(staged.closed, false);
  assert.equal(f.source.closed, false);
  assert.equal(f.state().phase, 'preparing');
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
  assert.equal(f.source.closed, true);
  assert.equal(f.runtimes.at(-1), staged);
});

for (const [from, to] of [[codex, agy], [sdk, codex], [agy, sdk]]) test(`early disconnect from ${name(to)} resumes the original ${name(from)} binding`, async t => {
  const f = await fixture(t, from), initialId = f.launches[0].id;
  await f.route(to); await f.transfer(ownerDraft);
  const newId = f.router.snapshot('pane').runtimeSessionId;
  f.runtimes.at(-1).state('disconnected');
  await f.router.settled();
  await f.transfer({ ...ownerDraft, version: 4, text: 'draft after disconnect' });
  assert.equal(f.state().outcome, 'restored');
  assert.equal(f.launches.at(-1).suppliedId, initialId);
  assert.equal(f.hosts.get('pane').agent, from.agent);
  assert.equal(f.router.snapshot('pane').handoff.draft.text, 'draft after disconnect');
  assert.ok(f.handed.length >= 1);
  await f.router.reconcile();
  assert.equal(f.state().outcome, 'restored');
  const restored = f.runtimes.at(-1);
  const send = text => f.router.send('pane', restored.spec.runtimeSessionId, { clientMessageId: text, text }, 'owner');
  const reject = t.mock.method(restored, 'send', () => ({ status: 'rejected' }));
  await send('refused');
  assert.equal(f.router.snapshot('pane').handoff.draft.text, 'draft after disconnect');
  reject.mock.restore();
  await send('accepted');
  assert.equal(f.router.snapshot('pane').handoff, null);
});

test('a switch holds notices while the original lead can still return and releases them on restoration', async t => {
  const releases = [];
  const f = await fixture(t, codex, {}, { sendSwitchHandoff() {}, settleLeadSwitch: id => releases.push(f.router.providerSessionId(id)) }, 'ssh');
  await f.route(agy); await f.transfer();
  assert.deepEqual(releases, []);
  f.runtimes.at(-1).state('disconnected');
  await f.router.settled();
  await f.transfer();
  assert.deepEqual(releases, [f.launches[0].id]);
});

test('an SSH lead still waits for owner input and can recover after a refused first message', async t => {
  const f = await fixture(t, codex, {}, { sendSwitchHandoff() {} }, 'ssh');
  await f.route(agy); await f.transfer(ownerDraft);
  const runtime = f.runtimes.at(-1), id = runtime.spec.runtimeSessionId, reply = Promise.withResolvers();
  runtime.send = () => reply.promise;
  const sent = f.router.send('pane', id, { clientMessageId: 'first', text: 'continue' }, 'owner');
  const waiting = () => f.router.awaitingLeadInput('pane', id);
  const pending = waiting();
  reply.resolve({ status: 'rejected' });
  await sent;
  assert.deepEqual([pending, waiting(), f.router.failed('pane', id)], [true, true, true]);
  await f.router.settled();
  await f.transfer(ownerDraft);
  assert.deepEqual([f.state().outcome, f.launches.at(-1).suppliedId], ['restored', f.launches[0].id]);
});

for (const action of ['refused command', 'accepted command', 'refusal before queued reply']) {
  test('the first SSH lead input settles only on acceptance: ' + action, async t => {
    const released = [];
    const f = await fixture(t, agy, {}, { sendSwitchHandoff() {}, settleLeadSwitch(id) {
      if (!f.router.awaitingLeadInput(id, f.router.snapshot(id).runtimeSessionId)) released.push(id);
    } }, 'ssh');
    await f.route(codex); await f.transfer(ownerDraft);
    const runtime = f.runtimes.at(-1), id = runtime.spec.runtimeSessionId;
    const waiting = () => f.router.awaitingLeadInput('pane', id);
    if (action === 'refusal before queued reply') {
      runtime.send = ({ clientMessageId }) => {
        runtime.api.publish('input.receipt', { clientMessageId, status: 'rejected' });
        return { clientMessageId, status: 'queued' };
      };
      const send = () => f.router.send('pane', id, { clientMessageId: 'first', text: 'continue' }, 'owner');
      assert.deepEqual([(await send()).status, (await send()).status, f.router.snapshot('pane').handoff.draft], ['rejected', 'rejected', ownerDraft]);
    } else {
      const result = Promise.withResolvers();
      runtime.shell = () => result.promise;
      const shell = key => f.router.shell('pane', id, key, 'echo test');
      const pending = shell('first');
      assert.equal(waiting(), true);
      if (action === 'refused command') {
        result.reject(error('input_refused'));
        await assert.rejects(pending, { code: 'input_refused' });
      } else {
        result.resolve({ exitCode: null });
        await pending;
        await shell('second');
      }
    }
    const accepted = action === 'accepted command';
    assert.deepEqual([waiting(), released, f.router.failed('pane', id)], [!accepted, accepted ? ['pane'] : [], !accepted]);
  });
}

for (const [events, reply, late, expected] of [
  [[], 'queued', false, 'queued'],
  [['consumed'], 'unknown', false, 'consumed'], [[], 'unknown', 'consumed', 'consumed'], [['rejected'], 'consumed', false, 'consumed'],
  [['rejected'], 'delivered', false, 'rejected'], [['rejected', 'queued'], 'queued', false, 'rejected'],
  [[], 'throw', 'consumed', 'consumed'], [['unknown'], 'throw', 'consumed', 'consumed'], [['unknown'], 'delivered', false, 'unknown'],
  [[], 'throw', 'delivered', 'delivered'], [[], 'unknown', 'delivered', 'delivered'], [[], 'delivered', 'unknown', 'unknown'],
  [[], 'rejected', 'delivered', 'rejected'], [[], 'rejected', 'consumed', 'consumed'],
]) test(`first lead input with events ${events}, reply ${reply} and late receipt ${late}`, async t => {
  const releases = [], replies = [], clientMessageId = 'first';
  const f = await fixture(t, agy, {}, { sendSwitchHandoff() {}, settleLeadSwitch: id => releases.push(id), onOwnerReply: id => replies.push(id) }, 'ssh');
  await f.route(codex); await f.transfer(ownerDraft);
  const runtime = f.runtimes.at(-1), id = runtime.spec.runtimeSessionId;
  const emit = status => runtime.api.publish('input.receipt', { clientMessageId, status });
  const sent = t.mock.method(runtime, 'send', () => {
    events.forEach(emit);
    if (reply === 'throw') throw error('send_failed');
    return { clientMessageId, status: reply };
  });
  const send = () => f.router.send('pane', id, { clientMessageId, text: 'first' }, 'owner');
  if (reply === 'throw') await assert.rejects(send(), { code: 'send_failed' });
  else assert.equal((await send()).status, late ? reply : expected);
  if (late) {
    assert.equal(f.router.awaitingLeadInput('pane', id), reply !== 'delivered');
    emit(late);
    emit(late);
  }
  // A live unknown receipt settles delivery without accepting first input; a later unknown receipt cannot undo an already-accepted delivery.
  const repeat = await send(), accepted = ['queued', 'delivered', 'consumed'].includes(expected) || !!late && reply === 'delivered';
  assert.deepEqual([repeat.status, sent.mock.callCount()], [expected, 1]);
  assert.deepEqual([f.router.awaitingLeadInput('pane', id), releases, replies, f.router.failed('pane', id)],
    [!accepted, accepted ? ['pane'] : [], accepted ? ['pane'] : [], !accepted]);
});

test('a sent owner message ends automatic recovery eligibility', async t => {
  const released = [];
  const f = await fixture(t, codex, {}, { settleLeadSwitch(id) {
    if (!f.router.awaitingLeadInput(id, f.router.snapshot(id).runtimeSessionId)) released.push(id);
  } });
  await f.route(agy); await f.transfer();
  const id = f.router.snapshot('pane').runtimeSessionId;
  await f.router.send('pane', id, { clientMessageId: 'owner-message', text: 'continue' }, 'owner');
  assert.deepEqual(released, ['pane']);
  assert.equal(f.router.snapshot('pane').handoff, null);
  f.runtimes.at(-1).state('disconnected');
  await f.router.settled();
  assert.equal(f.router.snapshot('pane').state, 'disconnected');
  assert.equal(f.launches.length, 2);
});

test('a background role notice neither rearms completion nor counts as the first owner message', async t => {
  const f = await fixture(t, codex);
  await f.route(agy); await f.transfer(ownerDraft);
  const id = f.router.snapshot('pane').runtimeSessionId;
  await f.router.send('pane', id, { clientMessageId: 'role-notice', text: 'A role has ended.' }, 'system');
  const started = f.events.find(event => event.runtimeSessionId === id && event.type === 'turn.started');
  assert.equal(started.payload.origin, 'automatic');
  f.runtimes.at(-1).state('disconnected');
  await f.router.settled();
  await f.transfer(ownerDraft);
  assert.equal(f.state().outcome, 'restored');
});

test('early recovery can reuse the already acknowledged draft when the new surface did not attach', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, codex, { handoffTimeoutMs: 15 });
  await f.route(agy); await f.transfer(ownerDraft);
  f.runtimes.at(-1).state('disconnected');
  await f.router.settled();
  assert.equal(f.state().phase, 'preparing');
  t.mock.timers.tick(15);
  await f.router.settled();
  assert.equal(f.state().outcome, 'restored');
  assert.deepEqual(f.router.snapshot('pane').handoff.draft, ownerDraft);
});

test('the host exposes a seat on another CLI as the lead to move to, in either mode, and preserves the selected path and model', () => {
  let seats = { conductor: true, leadAgent: 'claude', leads: { claude: { model: sdk.model } } };
  const host = createHostInputs({ routing: { seatsInfo: () => seats } });
  const select = () => ({ path: 'api' }), source = { spec: { agent: 'codex', projectId: 'project' } };
  assert.deepEqual(host.leadSwitchTarget(source, select), { ...sdk, effort: null, fast: false });
  seats = { ...seats, conductor: false };
  assert.deepEqual(host.leadSwitchTarget(source, select), { ...sdk, effort: null, fast: false }, 'the seat is the lead with conductor mode off as well');
  assert.equal(host.leadSwitchTarget({ spec: { agent: 'claude', projectId: 'project' } }, select), null, 'a lead already on the seat has nowhere to move');
  assert.deepEqual(host.leadSwitchTarget({ spec: { ...source.spec, kind: 'ssh' } }, select), { ...sdk, effort: null, fast: false },
    'an SSH lead moves to the seat as a local one does');
});

test('cross-CLI switch notices show the switch in progress, failure and the history line in Chinese', t => {
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  stubGlobals(t, { document: { documentElement: {} } });
  const load = rendererLoader({}, /\/i18n$/);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { switchLine, switchNote, switchNoteCode } = load('src/features/native-session/native-words.ts');
  const state = { current: 'native', target: 'native', fromAgent: 'agy', toAgent: 'codex', toModel: codex.model,
    previousSession: { agent: 'agy', providerSessionId: 'source-id' } };
  for (const phase of ['waiting-turn', 'preparing', 'switching']) assert.ok(switchLine({ ...state, phase }), phase);
  assert.equal(switchNote({ ...state, phase: 'stable', outcome: 'switched' }), '已切换到 Codex · gpt-6.2-sol，之前的对话可从历史恢复。');
  assert.match(switchNote({ ...state, phase: 'stable', outcome: 'failed', reason: '请先登录 Codex。' }), /保留.*原会话。.*请先登录/);
  for (const [cause, expected] of [
    ['codex_auth_required', /Codex 没有登录.*重试切换/],
    ['cli_not_installed', /未安装 Codex.*安装后/],
    ['switch_start_failed', /Codex 启动失败.*能正常启动/],
    ['handoff_file_unavailable', /交接文件.*写入权限和磁盘空间/],
  ]) assert.match(switchNote({ ...state, phase: 'stable', outcome: 'failed', cause, requestId: 'retry' }), expected);
  // A cause with no sentence of its own is still told: in words when the code is known, else as an unknown problem, with the code kept for the tooltip.
  const unnamed = { ...state, phase: 'stable', outcome: 'failed', requestId: 'retry', reason: '运行方式切换失败，已保留原会话。' };
  assert.match(switchNote({ ...unnamed, cause: 'resume_unavailable' }), /原会话。 原因：上一段对话已无法继续。 请确认 Codex 已就绪/);
  assert.equal(switchNoteCode({ ...unnamed, cause: 'resume_unavailable' }), undefined, 'a cause told in words leaves no code');
  for (const cause of ['brand_new_code', '-32600']) {
    assert.match(switchNote({ ...unnamed, cause }), /原会话。 原因：未能识别的问题。 请确认 Codex 已就绪/);
    assert.equal(switchNoteCode({ ...unnamed, cause }), cause);
  }
  // A change of model on the same CLI has no sentence from main: what its runtime raised is told in words too.
  const sameCli = { ...unnamed, fromAgent: 'claude', toAgent: 'claude' };
  for (const cause of ['resume_history_unavailable', 'missing_resume_identity', 'process_exited', 'codex_start_failed', 'agy_invalid_model', 'sdk_startup_failed']) {
    assert.doesNotMatch(switchNote({ ...sameCli, cause }), /未能识别的问题|[a-z]+_[a-z]+/, cause);
  }
  assert.match(switchNote({ ...unnamed, cause: 'billing_identity_mismatch' }), /原因：Claude Code 没有使用这个密钥。 请确认/);
});

test('a move that failed is kept in the diagnostic log with its cause and where it was going', async t => {
  const failed = Promise.withResolvers();
  const f = await fixture(t, codex, {}, { diagnosticLog: { record: entry => { if (entry.event === 'switch_failed') failed.resolve(entry); } } });
  f.stages.set('agy', { failure: 'agy_auth_required' });
  await f.route(agy);
  const entry = await failed.promise;
  assert.deepEqual([entry.agent, entry.code, entry.terminalId], ['codex', 'agy_auth_required', 'pane']);
  assert.match(entry.reason, /^agy · gemini-3.1-pro · /);
});

test('the history entry opens only the current switch’s exact previous session in another pane', async t => {
  const f = await fixture(t, codex), requests = [];
  f.openHistory = (start, spec, previous) => { requests.push({ start, spec, previous }); return 'history-pane'; };
  await f.route(agy);
  await f.transfer();
  const change = f.state();
  await assert.rejects(() => f.router.openPrevious('pane', change.changeId - 1));
  assert.equal(await f.router.openPrevious('pane', change.changeId), 'history-pane');
  assert.deepEqual(requests.map(item => item.previous), [{ agent: 'codex', providerSessionId: f.launches[0].id }]);
  assert.equal(requests[0].spec.cwd, f.source.spec.cwd);
  assert.equal(f.hosts.get('pane').agent, 'agy');
});

test('the later switch update wins when the pane returns from startup to waiting for the owner', () => {
  const load = rendererLoader({}, /\/i18n$/);
  const { resolveSwitch } = load('src/features/native-session/native-store.ts');
  const start = { changeId: 3, revision: 6, phase: 'preparing' };
  const waiting = { ...start, revision: 7, phase: 'waiting-turn' };
  const entry = switchState => ({ model: { switchState } });
  assert.equal(resolveSwitch(start, entry(waiting)), waiting);
  assert.equal(resolveSwitch(waiting, entry(start)), waiting);
});

test('a draft offer accepts four supported images at their original size', () => {
  const image = 'data:image/png;base64,' + 'A'.repeat(5 * 1024 * 1024);
  assert.equal(validHandoff({ handoff: { changeId: 1, draft: { ...emptyDraft, images: Array(4).fill(image) } } }), true);
});

test('the switch event accepts older payloads and bounds cross-CLI switch details', () => {
  const stream = createEventStream({ agent: 'codex', projectId: 'p', terminalId: 't', runtimeSessionId: 'runtime' }, () => {});
  const state = { changeId: 1, current: 'native', target: 'native', phase: 'waiting-turn', background: { known: true, count: 0 }, requestId: null, reason: null };
  const valid = { ...state, fromAgent: 'codex', toAgent: 'agy', toModel: agy.model, previousSession: { agent: 'codex', providerSessionId: 'source' } };
  assert.equal(validEvent(stream.publish('switch.updated', { ...state, phase: 'preparing' })), true);
  assert.equal(validEvent(stream.publish('switch.updated', valid)), true);
  assert.equal(validEvent(stream.publish('switch.updated', { ...valid, toEffort: 'x'.repeat(200), toFast: 'ultrafast' })), true);
  for (const patch of [{ fromAgent: 'shell' }, { toModel: 'x'.repeat(201) }, { phase: 'handing-off' }, { toEffort: 'x'.repeat(201) }, { toFast: 'yes' },
    { previousSession: { agent: 'codex', providerSessionId: '../path' } }]) {
    assert.equal(validEvent(stream.publish('switch.updated', { ...valid, ...patch })), false);
  }
});
