const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');

const terminal = { agent: 'claude', path: 'terminal', model: 'claude-sonnet-4-6' };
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
  function state(value) { api.publish('session.state', { state: value, reason: null }); }
  async function open(resume) {
    const { agent, model, providerSessionId } = spec, stage = fixture.stages.get(agent);
    const id = resume ? providerSessionId : agent + '-conversation-' + fixture.launches.length;
    fixture.launches.push({ agent, model, resume, suppliedId: providerSessionId, id, source: fixture.hosts.get('pane'), context: spec.context });
    state('starting');
    stage?.started?.resolve(record);
    if (stage?.hold) await stage.hold.promise;
    if (stage?.failure) throw error(stage.failure);
    api.provider(id);
    api.publish('routing.updated', { declared: { model }, effective: { model, effort: null, fast: null } });
    state('idle');
    return { providerSessionId: id };
  }
  Object.assign(record, { start: () => open(false), resume: () => open(true), prepareResume() {}, state,
    snapshot: () => ({ ...api.snapshot(), requests: record.requests }), activity: () => ({ known: true, count: record.background }),
    readAccount: () => ({ kind: fixture.stages.get(spec.agent)?.account ?? 'subscription' }),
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
      fixture.stages.get(spec.agent)?.hold?.reject(error('session_closed'));
      state('stopped');
    },
  });
  fixture.runtimes.push(record);
  return record;
}

function appShell(project, fixture) {
  const { hosts: sessions, record, order, launches } = fixture;
  const launchPlans = new Map(), nativeSpecs = new Map(), noteFiles = new Map(), disposals = [];
  const store = { findTerminal: () => ({ project, record }), setRestore: (_id, patch) => { record.restore = { ...record.restore, ...patch }; } };
  const host = spec => ({ ...spec, terminalId: 'pane', projectId: project.id, bootstrapFile: path.join(project.path, 'pane.json'),
    nativeRuntimeSessionId: spec.runtimeSessionId, status: 'codex', cliActive: true,
    completionWork: { tasks: new Map(), services: new Set(), changed() {} },
    promptQueue: { items: [], list() { return this.items; }, changed() {} } });
  const deps = {
    sessions, store, randomUUID, launchPlans, nativeSpecs, findProject: () => project, broadcast() {}, applyActivity() {}, scheduleState() {},
    writeBootstrap() {}, writeFileAtomic: (file, note) => noteFiles.set(file, note),
    launchCommand: (_, history) => history ? 'fake-resume' : 'fake-start',
    startTerminal(id, _starting, source) {
      const plan = launchPlans.get(id), { agent, threadId } = plan;
      const staged = host({ agent, sessionId: 'terminal-' + launches.length, sessionKey: source.sessionKey, controlCapability: source.controlCapability });
      const providerId = threadId || 'claude-terminal-' + launches.length;
      launches.push({ agent, id: providerId, suppliedId: threadId, resume: !!threadId, source, plan });
      Object.assign(staged, { switchPreviousHost: source, claudeSessionId: providerId,
        cliState: { state: 'idle', sessionId: staged.sessionId }, skillNote: 'Standard startup note', skillNoteFile: path.join(project.path, 'stage.txt') });
      fixture.terminalSetup?.(staged);
      sessions.set(id, staged);
      store.setRestore(id, { agent, threadId: providerId, nativeTransport: null });
      fixture.terminalStarted?.resolve(staged);
    },
    disposeTerminal(id, options) {
      assert.equal(options.preserveSwitch, true);
      const current = sessions.get(id);
      disposals.push(current);
      if (!current.nativeStructured) order.push('close:terminal');
      sessions.delete(id); nativeSpecs.delete(id);
    },
    nativeEnvironment: () => ({}),
  };
  Object.assign(deps, createSwitchHost(deps));
  return { ...deps, host, disposals, noteFiles };
}

async function fixture(t, surface, switchOptions = {}) {
  const parent = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'cross-cli-engine-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = { id: 'project', kind: 'local', path: root };
  const handoff = { handoffFile: path.join(root, 'lead-handoff.md'), switchSummary: 'Open work: parser tests and review.' };
  fs.writeFileSync(handoff.handoffFile, handoff.switchSummary);
  const f = { hosts: new Map(), record: { restore: {} }, launches: [], runtimes: [], stages: new Map(), order: [], events: [], handed: [] };
  const shell = appShell(project, f);
  const spec = { agent: surface.agent, owner: 'gui', kind: 'local', projectId: project.id, terminalId: 'pane', cwd: project.path,
    sessionId: 'original-pane', sessionKey: 'pane-key', controlCapability: 'pane-control', providerSessionId: null, model: surface.model };
  const provider = { create: (spec, emit) => fakeNative(spec, emit, f), facts: () => [], usage: { summary: () => ({}) },
    history: spec => f.history?.(spec) ?? [] };
  let target;
  const router = createRouter({
    claude: provider, codex: provider, agy: provider, settings: { get: () => ({ claudePath: 'api-only' }) }, switchOptions,
    resolveSpec: () => spec, chooseSwitchTarget: () => target, checkSwitchTarget: (...args) => f.preflight?.(...args),
    async prepareHandoff(source, selected, options) {
      f.handed.push({ source, selected });
      return f.handoffOverride ? f.handoffOverride(source, selected, options) : handoff;
    },
    prepareFallbackHandoff: (...args) => f.fallback?.(...args),
    terminalSessions: shell.localSwitchSessions, observeTerminal: shell.observeSwitchTerminal, prepareTerminal: shell.prepareSwitchTerminal,
    activateNative: shell.activateNative, terminal: () => assert.fail('unexpected terminal fallback'),
    saveSession: (_id, { agent, providerSessionId }) => { f.record.restore = { agent, threadId: providerSessionId, terminal: true, codex: true }; },
    emit(event) {
      assert.ok(validEvent(event), event.type);
      f.events.push(event);
      if (event.type !== 'session.state' || event.payload.state !== 'starting') return;
      const { terminalId: id, runtimeSessionId } = event, nativeSpec = shell.nativeSpecs.get(id);
      if (!nativeSpec || f.hosts.get(id)?.nativeRuntimeSessionId === runtimeSessionId) return;
      const next = shell.host({ ...nativeSpec, runtimeSessionId, nativeStructured: true, nativeSpec });
      if (nativeSpec.switchHost) { shell.retainAgentState(next, nativeSpec.switchHost); delete nativeSpec.switchHost; }
      f.hosts.set(id, next);
    },
  });
  t.after(() => router.close());
  if (surface.path === 'terminal') {
    const original = shell.host({ ...spec, runtimeSessionId: 'original-terminal', claudeSessionId: 'original-claude', agentSettings: { model: surface.model } });
    original.cliState = { sessionId: original.sessionId, state: 'idle' };
    f.hosts.set('pane', original);
    f.record.restore = { terminal: true, codex: true, agent: 'claude', threadId: 'original-claude' };
  } else {
    shell.nativeSpecs.set('pane', spec);
    await router.start('pane', { agent: surface.agent });
  }
  return Object.assign(f, { shell, router, handoff, source: f.runtimes[0], original: f.hosts.get('pane'),
    state: () => router.switchState('pane'),
    route(next) { target = next; return router.reconcileLead(project.id, new Set(['pane'])); },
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

for (const from of [terminal, sdk, codex, agy]) for (const to of [terminal, sdk, codex, agy]) {
  if (from === to) continue;
  test(`${name(from)} can switch to ${name(to)} on the same pane without submitting a turn`, async t => {
    const f = await fixture(t, from);
    const crosses = from.agent !== to.agent, sourceId = f.source ? f.launches[0].id : f.original.claudeSessionId;
    const calls = f.original.calls = { calls: new Map([['role-run', { id: 'role-run', dispatch: true }]]) };
    const queue = f.original.promptQueue;
    f.source?.api.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'source-only' } }, { itemId: 'original-message' });
    await f.route(to);
    assert.equal(f.state().phase, 'preparing');
    assert.equal(f.hosts.get('pane'), f.original);
    assert.equal(!!f.source?.closed, false);
    await f.transfer(ownerDraft);
    const state = f.state(), opened = f.launches.at(-1), active = f.hosts.get('pane');
    assert.equal(state.outcome, 'switched'); assert.equal(state.current, to.path);
    assert.equal(active.agent, to.agent);
    if (f.source) assert.equal(f.source.closed, true);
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
    if (to.path === 'terminal') {
      assert.equal(opened.plan.command, 'fake-start');
      assert.equal(opened.plan.handoffFile, f.handoff.handoffFile);
      assert.ok(f.shell.noteFiles.get(active.skillNoteFile).includes(f.handoff.handoffFile.replace(/\\/g, '/')));
    } else {
      assert.equal(opened.suppliedId, null); assert.equal(opened.model, to.model);
      assert.ok(opened.context.includes(f.handoff.handoffFile.replace(/\\/g, '/')));
      assert.ok(opened.context.includes(f.handoff.switchSummary));
    }
  });
}

test('replying, permissions and queued input each hold the cross-CLI handoff', async t => {
  const f = await fixture(t, codex);
  f.source.state('running');
  await f.route(agy);
  assert.equal(f.state().phase, 'waiting-turn');
  f.source.requests.push({ id: 'approval' }); f.source.state('idle'); await f.router.settled();
  assert.equal(f.state().phase, 'waiting-turn');
  f.source.requests.pop();
  f.source.api.publish('input.receipt', { clientMessageId: 'waiting', status: 'queued' }); await f.router.settled();
  assert.equal(f.state().phase, 'waiting-turn');
  assert.equal(f.handed.length, 0);
  f.source.api.publish('input.receipt', { clientMessageId: 'waiting', status: 'consumed' }); await f.router.settled();
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
});

for (const choice of ['wait', 'now']) test(`only in-process work holds the switch and the owner can choose ${choice}`, async t => {
  const f = await fixture(t, terminal), { original } = f;
  original.submissions = { hasText: true };
  original.calls = { calls: new Map([['live', { id: 'live' }], ['done', { id: 'done', done: true }], ['dispatch', { id: 'dispatch', dispatch: true }]]) };
  original.completionWork.tasks.set('job', { id: 'job' });
  original.completionWork.services.add('service');
  await f.route(codex);
  assert.equal(f.state().reason, '输入框里有未发送的文字');
  original.submissions.hasText = false;
  await f.observe();
  assert.equal(f.state().phase, 'awaiting-choice');
  assert.deepEqual(f.state().background, { known: true, count: 3 });
  assert.equal(f.answer(choice).accepted, true);
  await f.router.settled();
  if (choice === 'wait') {
    assert.equal(f.state().phase, 'waiting-background'); assert.equal(f.handed.length, 0);
    original.calls.calls.get('live').done = true; original.completionWork.tasks.clear(); original.completionWork.services.clear();
    await f.observe();
  }
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
  assert.equal(f.hosts.get('pane').calls.calls.get('dispatch').dispatch, true);
});

test('an internal handoff turn can run on the source without rearming completion or going back to waiting', async t => {
  const f = await fixture(t, codex), began = Promise.withResolvers(), done = Promise.withResolvers();
  f.handoffOverride = async ({ spec }) => {
    assert.equal((await f.router.send('pane', spec.runtimeSessionId, { clientMessageId: 'handoff-turn', text: 'write the handoff' }, 'switch-handoff')).status, 'delivered');
    began.resolve();
    await done.promise;
    return f.handoff;
  };
  const pending = f.route(agy);
  await began.promise;
  assert.equal(f.source.snapshot().state, 'running');
  assert.equal(f.state().phase, 'handing-off');
  assert.equal(f.events.find(event => event.type === 'turn.started').payload.origin, 'automatic');
  f.source.state('waiting');
  assert.equal(f.state().phase, 'handing-off');
  f.source.state('idle'); done.resolve(); await pending;
  await f.transfer();
  assert.ok(f.events.every(event => event.type !== 'switch.updated' || event.payload.phase !== 'waiting-turn'));
  assert.deepEqual(f.runtimes.at(-1).sent, []);
});

for (const fault of ['timeout', 'reject', 'empty', 'unreadable', 'blank']) test(`a ${fault} handoff retries with a readable program handoff`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, codex, { prepareHandoffTimeoutMs: 12 });
  const started = Promise.withResolvers(), completion = Promise.withResolvers();
  f.handoffOverride = async () => {
    started.resolve();
    if (fault === 'timeout') return completion.promise;
    if (fault === 'reject') throw error('synthetic_handoff_error');
    if (fault === 'blank') {
      const handoffFile = f.handoff.handoffFile + '.blank';
      fs.writeFileSync(handoffFile, '\uFEFF \n');
      return { handoffFile };
    }
    return fault === 'empty' ? null : { handoffFile: f.handoff.handoffFile + '.missing' };
  };
  const fallbacks = [];
  f.fallback = (_source, target) => { fallbacks.push(target.agent); return f.handoff; };
  const pending = f.route(agy);
  await started.promise;
  if (fault === 'timeout') t.mock.timers.tick(12);
  await pending;
  assert.equal(f.state().handoffIncomplete, true);
  assert.deepEqual(fallbacks, ['agy']);
  await f.transfer();
  assert.equal(f.state().outcome, 'switched');
  assert.equal(f.state().handoffIncomplete, true);
  completion.resolve(f.handoff);
  assert.equal(f.runtimes.at(-1).spec.handoffFile, f.handoff.handoffFile);
});

test('two failed handoff attempts keep the source and explain why it could not switch', async t => {
  const f = await fixture(t, codex);
  f.handoffOverride = () => null;
  f.fallback = () => ({ handoffFile: f.handoff.handoffFile + '.missing' });
  await f.route(agy);
  assert.equal(f.state().cause, 'handoff_file_unavailable');
  assert.equal(f.state().outcome, 'failed');
  assert.equal(f.source.closed, false);
  assert.equal(f.launches.length, 1);
});

test('an incomplete handoff still asks what to do with background work that appeared during the note', async t => {
  const f = await fixture(t, codex);
  f.handoffOverride = () => {
    f.source.background = 2;
    return { ...f.handoff, handoffIncomplete: true };
  };
  await f.route(agy);
  assert.equal(f.state().phase, 'awaiting-choice');
  assert.equal(f.answer('wait').accepted, true);
  await f.router.settled();
  assert.equal(f.state().phase, 'waiting-background');
  assert.equal(f.source.closed, false);
  f.source.background = 0;
  await f.observe();
  await f.transfer();
});

test('switching now while the old lead writes still asks about its background tasks', async t => {
  const f = await fixture(t, codex);
  f.handoffOverride = (_source, _target, { noteRequested }) => {
    f.source.state('running');
    noteRequested();
    return { collect: () => ({ ...f.handoff, handoffIncomplete: true }) };
  };
  await f.route(agy);
  assert.equal(f.state().phase, 'handing-off');
  f.source.background = 1;
  assert.equal(f.answer('now').accepted, true);
  await f.router.settled();
  assert.equal(f.state().phase, 'awaiting-choice');
  assert.equal(f.source.closed, false);
  assert.equal(f.answer('wait').accepted, true);
  await f.router.settled();
  assert.equal(f.state().phase, 'waiting-background');
  f.source.background = 0;
  await f.observe();
  await f.transfer();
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

for (const failure of ['agy_auth_required', 'agy_cli_required', 'rpc_timeout']) test(`prewarm failure ${failure} keeps the source and only another routing save retries`, async t => {
  const f = await fixture(t, codex);
  f.stages.set('agy', { failure });
  await f.route(agy); await f.transfer(ownerDraft);
  assert.equal(f.state().outcome, 'failed'); assert.equal(f.state().cause, failure);
  assert.equal(f.hosts.get('pane'), f.original);
  assert.equal(f.source.closed, false);
  assert.equal(f.runtimes[1].closed, true);
  assert.deepEqual(f.router.snapshot('pane').handoff.draft, ownerDraft);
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
  await f.route(codex); await f.transfer();
  assert.equal(f.state().cause, 'codex_auth_required');
  assert.equal(f.runtimes.at(-1).closed, true);
  assert.deepEqual(f.runtimes.flatMap(record => record.sent), []);
  assert.equal(f.hosts.get('pane'), f.original);
});

test('Antigravity preflight refuses a confirmed unsigned-in account before asking the old lead', async t => {
  const f = await fixture(t, codex);
  f.history = ({ agent }) => {
    assert.equal(agent, 'agy');
    throw error('agy_auth_required');
  };
  await f.route(agy);
  assert.equal(f.state().cause, 'agy_auth_required');
  assert.equal(f.handed.length, 0);
  assert.equal(f.source.closed, false);
});

test('Claude API preflight detects a key refused by its read-only model list', async () => {
  const deps = { agents: { getState: () => ({ claude: { installed: true } }) },
    claudeRuntime: { credentials: { read: () => '<fixture-key>' } },
    netRequest: () => assert.fail, listModels: async key => {
      assert.equal(key, '<fixture-key>');
      return { status: 'invalid' };
    } };
  await assert.rejects(Promise.resolve().then(() => createHostInputs(deps).checkLeadSwitch({}, sdk)), /api_unavailable/);
});

test('a stalled native handshake reaps only the staged runtime', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, agy, { nativeReadyTimeoutMs: 19 });
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('codex', { started, hold });
  await f.route(codex);
  const pending = f.transfer();
  const staged = await started.promise;
  t.mock.timers.tick(19);
  await pending;
  assert.equal(f.state().cause, 'native_ready_timeout');
  assert.equal(staged.closed, true);
  assert.equal(f.source.closed, false);
});

test('the cross-CLI terminal has a scaled readiness limit and restores the saved source binding on timeout', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const f = await fixture(t, agy), { restore } = f.record;
  f.terminalStarted = Promise.withResolvers();
  f.terminalSetup = staged => Object.assign(staged, { status: 'starting', cliState: null });
  await f.route(terminal);
  const pending = f.transfer();
  const staged = await f.terminalStarted.promise;
  assert.equal(staged.switchPreviousHost, f.original);
  t.mock.timers.tick(35000 * timeoutScale);
  await pending;
  assert.equal(f.state().cause, 'terminal_ready_timeout');
  assert.equal(f.hosts.get('pane'), f.original);
  assert.equal(f.record.restore.agent, restore.agent);
  assert.equal(f.record.restore.threadId, restore.threadId);
  assert.deepEqual(f.shell.disposals, [staged]);
  assert.equal(f.source.closed, false);
});

for (const latest of [agy, terminal]) test(`a stale prewarm is stopped when routing changes to ${name(latest)}`, async t => {
  const f = await fixture(t, terminal);
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('codex', { started, hold });
  await f.route(codex);
  const warming = f.transfer(ownerDraft), obsolete = await started.promise;
  await f.route(latest); await warming;
  assert.equal(obsolete.closed, true);
  assert.equal(f.hosts.get('pane'), f.original);
  if (latest === terminal) {
    assert.equal(f.state().phase, 'stable'); assert.equal(f.state().outcome, undefined);
    return;
  }
  await f.transfer(ownerDraft);
  assert.equal(f.state().toAgent, 'agy'); assert.equal(f.state().outcome, 'switched');
  assert.ok(f.events.every(event => event.provider !== 'codex' || event.type !== 'path.changed'));
});

test('a routing save during handoff supersedes its result before any prewarm', async t => {
  const f = await fixture(t, terminal), started = Promise.withResolvers(), oldHandoff = Promise.withResolvers();
  f.handoffOverride = (_session, target) => {
    if (target.agent !== 'codex') return f.handoff;
    started.resolve();
    return oldHandoff.promise;
  };
  const first = f.route(codex); await started.promise;
  const last = f.route(agy);
  oldHandoff.resolve({ handoffFile: 'stale.txt', switchSummary: 'old target' });
  await Promise.all([first, last]);
  await f.transfer();
  assert.deepEqual(f.handed.map(call => call.selected.agent), ['codex', 'agy']);
  assert.deepEqual(f.launches.map(open => open.agent), ['agy']);
  assert.ok(!f.launches[0].context.includes('stale.txt'));
});

test('a superseded handoff waits for the busy source before the latest target starts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t, sdk, { prepareHandoffTimeoutMs: 7 });
  const began = Promise.withResolvers(), held = Promise.withResolvers();
  const fallback = [];
  f.fallback = (_source, target) => { fallback.push(target.agent); return f.handoff; };
  f.handoffOverride = (_source, target) => {
    if (target.agent === 'agy') return f.handoff;
    f.source.state('running'); began.resolve();
    return held.promise;
  };
  const first = f.route(codex);
  await began.promise;
  const next = f.route(agy);
  t.mock.timers.tick(7);
  await Promise.all([first, next]);
  assert.equal(f.source.closed, false);
  assert.deepEqual(f.launches.map(open => open.agent), ['claude']);
  assert.deepEqual(fallback, []);
  f.source.state('idle');
  await f.observe();
  await f.transfer();
  assert.equal(f.state().toAgent, 'agy');
  assert.deepEqual(fallback, ['agy']);
  assert.deepEqual(f.launches.map(open => open.agent), ['claude', 'agy']);
  held.resolve(f.handoff);
});

test('a terminal cannot reuse the idle observation that came before Agentrix submitted the note request', () => {
  const host = { terminalId: 'pane', sessionId: 'shell', agent: 'claude', cliActive: true,
    cliState: { sessionId: 'shell', state: 'idle', updatedAt: 10 }, leadHandoffActivity: { at: 11 } };
  const { observeSwitchTerminal } = createSwitchHost({});
  assert.equal(observeSwitchTerminal({ identity: host }).state, 'working');
  host.cliState.updatedAt = 12;
  assert.equal(observeSwitchTerminal({ identity: host }).state, 'idle');
});

test('a turn that starts during prewarm keeps the old lead and only a ready replacement can commit', async t => {
  const f = await fixture(t, codex);
  const started = Promise.withResolvers(), hold = Promise.withResolvers();
  f.stages.set('agy', { started, hold });
  await f.route(agy);
  const warming = f.transfer();
  const staged = await started.promise;
  f.source.state('running');
  hold.resolve();
  await warming;
  assert.equal(staged.closed, true);
  assert.equal(f.source.closed, false);
  assert.equal(f.state().phase, 'waiting-turn');
  f.source.state('idle');
  await f.observe();
  assert.equal(f.state().outcome, 'switched');
  assert.equal(f.source.closed, true);
});

for (const [from, to] of [[codex, agy], [terminal, codex], [agy, terminal]]) test(`early disconnect from ${name(to)} resumes the original ${name(from)} binding`, async t => {
  const f = await fixture(t, from), initialId = f.source ? f.launches[0].id : f.original.claudeSessionId;
  await f.route(to); await f.transfer(ownerDraft);
  const newId = f.router.snapshot('pane').runtimeSessionId;
  if (to.path === 'terminal') {
    f.hosts.get('pane').submissions = { hasText: true, sent: [] };
    f.router.input('pane', newId);
    assert.equal(f.router.failed('pane', newId), true, 'typing before Enter does not end recovery eligibility');
  } else f.runtimes.at(-1).state('disconnected');
  await f.router.settled();
  await f.transfer({ ...ownerDraft, version: 4, text: 'draft after disconnect' });
  assert.equal(f.state().outcome, 'restored');
  assert.equal(f.launches.at(-1).suppliedId, initialId);
  assert.equal(f.hosts.get('pane').agent, from.agent);
  assert.equal(f.router.snapshot('pane').handoff.draft.text, 'draft after disconnect');
  assert.equal(f.handed.length, 1);
  await f.router.reconcile();
  assert.equal(f.state().outcome, 'restored');
});

test('a sent owner message ends automatic recovery eligibility', async t => {
  const f = await fixture(t, codex);
  await f.route(agy); await f.transfer();
  const id = f.router.snapshot('pane').runtimeSessionId;
  await f.router.send('pane', id, { clientMessageId: 'owner-message', text: 'continue' }, 'owner');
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

test('terminal recovery stops once a recalled message is confirmed by the CLI', async t => {
  const f = await fixture(t, agy);
  await f.route(terminal); await f.transfer();
  const id = f.router.snapshot('pane').runtimeSessionId, landed = f.hosts.get('pane');
  landed.submissions = { sent: [''] };
  f.router.input('pane', id);
  landed.activityConfirmedInputAt = 10;
  assert.equal(f.router.failed('pane', id), false);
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

test('the host exposes only a conductor lead of another CLI and preserves the selected path and model', () => {
  let seats = { conductor: true, leadAgent: 'claude', leads: { claude: { model: terminal.model } } };
  const host = createHostInputs({ routing: { seatsInfo: () => seats } });
  const select = () => ({ path: 'terminal' }), source = { spec: { agent: 'codex', projectId: 'project' } };
  assert.deepEqual(host.leadSwitchTarget(source, select), terminal);
  seats = { ...seats, conductor: false };
  assert.equal(host.leadSwitchTarget(source, select), null);
});

test('cross-CLI switch notices show idle, draft, handoff, startup, failure and history recovery in Chinese', t => {
  const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
  stubGlobals(t, { document: { documentElement: {} } });
  const load = rendererLoader({}, /\/i18n$/);
  load('src/shared/i18n.ts').applyLanguage('zh');
  const { switchLine, switchNote } = load('src/features/native-session/native-words.ts');
  const state = { current: 'native', target: 'native', fromAgent: 'agy', toAgent: 'codex', toModel: codex.model,
    previousSession: { agent: 'agy', providerSessionId: 'source-id' } };
  assert.match(switchLine({ ...state, phase: 'waiting-turn' }), /空闲后.*Codex/);
  assert.match(switchLine({ ...state, phase: 'waiting-turn', reason: '输入框里有未发送的文字' }), /未发送的文字/);
  assert.match(switchLine({ ...state, phase: 'handing-off' }), /正在准备交接.*Codex/);
  assert.match(switchLine({ ...state, phase: 'handing-off', requestId: 'writing' }), /旧总指挥正在写交接说明/);
  assert.match(switchLine({ ...state, phase: 'preparing' }), /正在启动 Codex/);
  assert.match(switchNote({ ...state, phase: 'stable', outcome: 'switched', handoffIncomplete: true }), /可从历史恢复。.*交接资料不完整/);
  assert.match(switchNote({ ...state, phase: 'stable', outcome: 'failed', reason: '请先登录 Codex。' }), /保留.*原会话。.*请先登录/);
});

test('the switch event accepts older payloads and bounds cross-CLI switch details', () => {
  const stream = createEventStream({ agent: 'codex', projectId: 'p', terminalId: 't', runtimeSessionId: 'runtime' }, () => {});
  const state = { changeId: 1, current: 'native', target: 'native', phase: 'handing-off', background: { known: true, count: 0 }, requestId: null, reason: null };
  const valid = { ...state, fromAgent: 'codex', toAgent: 'agy', toModel: agy.model, previousSession: { agent: 'codex', providerSessionId: 'source' } };
  assert.equal(validEvent(stream.publish('switch.updated', { ...state, phase: 'preparing' })), true);
  assert.equal(validEvent(stream.publish('switch.updated', valid)), true);
  for (const patch of [{ fromAgent: 'shell' }, { toModel: 'x'.repeat(201) }, { handoffIncomplete: 'true' },
    { previousSession: { agent: 'codex', providerSessionId: '../path' } }]) {
    assert.equal(validEvent(stream.publish('switch.updated', { ...valid, ...patch })), false);
  }
});
