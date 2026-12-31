const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { modeNote, launchNote, routingChangeNote } = require('../electron/features/routing/mode-notes.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');
const { createNativeHost, launchRemote } = require('../electron/features/native-session/host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createRoleNotices } = require('../electron/features/terminal-events/role-notices.cjs');
const { bindRoleConversation, leadRunRegistry } = require('../electron/features/agents/lead-runs.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { randomUUID } = require('node:crypto');

test('writing a session mode reports a switch only when it replaces the other mode', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-mode-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const file = path.join(folder, 'session.json'), mode = () => fs.readFileSync(file + '.mode', 'utf8');
  assert.equal(updateBootstrapMode(file, false), false, 'the first write is the launch, not a switch');
  assert.equal(mode(), 'native\n');
  assert.equal(updateBootstrapMode(file, false), false);
  assert.equal(updateBootstrapMode(file, true), true);
  assert.equal(mode(), 'conductor\n');
  assert.equal(updateBootstrapMode(file, true), false);
  assert.equal(updateBootstrapMode(file, undefined), true, 'a project without the flag is native');
  assert.equal(mode(), 'native\n');
});

test('the mode note names the new mode, and a conductor is sent to its instructions and tools', () => {
  const conductor = modeNote(true, 'C:\\routing\\model-routing.md'), native = modeNote(false, 'C:/routing/model-routing.md');
  assert.match(conductor, /owner has just switched this conversation's mode/);
  assert.match(conductor, /in conductor mode/);
  assert.match(conductor, /read C:\/routing\/model-routing\.md when you need them\.$/);
  assert.doesNotMatch(conductor, /read and follow/);
  assert.match(conductor, /In the shared group chat, after any other start, give each assigned role a line opening with @ and its name \(@前端, @Frontend\)/);
  assert.match(conductor, /toOwner: true .*, then end the turn without a word; the role answers the owner\./);
  assert.match(conductor, /\(@前端, @Frontend\) with its task in one or two sentences, then end the turn at once\. Elsewhere, no @ on names\./);
  assert.match(conductor, /no changed files, retold handbacks, launches or model settings;/);
  assert.doesNotMatch(conductor, /tell the owner what you launched/);
  assert.match(conductor, /Agentrix notifies you when a role ends or waits for input\./);
  assert.doesNotMatch(modeNote(true, '/remote/guide.md', true), /local Claude Code terminal/);
  assert.match(native, /in native mode/);
  assert.doesNotMatch(native, /model-routing|start_role/);
  assert.doesNotMatch(modeNote(true, undefined), /read and follow|when you need them/);
});

test('conductor startup and mode switching both give the lead the role escalation rules', () => {
  const startup = conductor => launchNote({ conductor });
  for (const text of [startup(true), modeNote(true)]) {
    assert.match(text, /In role_result, decide each needsDecision and continue or restart the role;/);
    assert.match(text, /Ask the owner only about irreversible or outward-facing actions or undelegated product decisions/);
    assert.match(text, /, once: one question per @Owner paragraph, its options as a list right under it, recommended first\./);
    assert.match(text, /You hold commits, pushes, releases and secrets; roles run commands and tests in their allowed files, never commit or push\./);
    assert.match(text, /End only processes you started, by noted process id, never by program name/);
    assert.match(text, /Ask builders for targeted tests of their part's rules, errors and invalid states\. Once every role has handed back /);
    assert.match(text, /Return to the builder (?:at once \(await no other check\) )?only what loses data, however rare, or breaks the owner's words; list all else as open items\. A test of the finding proves its repair: waive_check\. In role_result/);
    assert.match(text, /do a needsApproval yourself if allowed, else ask the owner; if approved, restart it wider/);
  }
  for (const text of [startup(false), modeNote(false)]) assert.doesNotMatch(text, /needsDecision|needsApproval/);
});

test('SSH conductor notes name no interactive role menus and never ask to reopen: every SSH lead has its role tools', () => {
  const context = launchNote({ conductor: true, remote: true, guidePath: '{AGENTRIX_ROUTING}' });
  assert.doesNotMatch(context, /answer_role/);
  const change = modeNote(true, null, true);
  assert.doesNotMatch(change, /read and follow|when you need them|\{AGENTRIX_/);
  for (const text of [change, context, modeNote(false, null, true), modeNote(true, null, true, true, false)]) assert.doesNotMatch(text, /reopen/i);
});

test('a running conductor is told changed roles once; native mode, an unchanged team and its own seat tell nothing', t => {
  const { RoutingStore } = require('../electron/features/routing/store.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-routing-change-'));
  const project = { id: 'p', name: 'Isolated', path: path.join(root, 'project') }; fs.mkdirSync(project.path);
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }) });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  assert.equal(store.teamChange(project, 'session', undefined), null, 'native mode tells no seats');
  const orchestrator = { model: 'claude-fable-5-2', effort: 'medium' };
  const save = (orchestrator, roles = {}) => store.setRouting('project', 'p', { roles: { orchestrator, ...roles }, conductor: true }, store.seatsInfo('p').routing.digest);
  assert.equal(save(orchestrator).ok, true);
  const solo = store.teamChange(project, 'session', undefined);
  assert.match(solo.note, /only the orchestrator/i, 'without a receipt even a solo team is not presumed known');
  assert.equal(save(orchestrator, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } }).ok, true);
  assert.match(store.teamChange(project, 'session', undefined).note, /reviewer = /);
  const first = store.teamChange(project, 'session', solo.team);
  assert.match(first.note, /^Agentrix: this is your team as it stands now\. These seats replace any you were told before, including the table in the routing guide: see below\. /);
  assert.match(first.note, /in conductor mode: forget how you used to work.*Your team \(seat = name \(permissions\): duty\): reviewer = 审查 \(read-only\): /);
  assert.doesNotMatch(first.note, /orchestrator =|claude-haiku|claude-fable/, 'the table lists workers without models');
  assert.doesNotMatch(first.note, /only the orchestrator is on this team/i);
  assert.equal(store.teamChange(project, 'session', first.team).note, null, 'an unchanged team is not told again');
  assert.equal(save({ ...orchestrator, effort: 'high' }, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } }).ok, true);
  assert.equal(store.teamChange(project, 'session', first.team).note, null, 'the orchestrator seat moves the session instead');
});

test('solo conductor mode notes, dynamic role removal, and start_role refusal tell the lead to work directly', async t => {
  for (const text of [
    launchNote({ conductor: true, roles: false, guidePath: '/guide.md' }),
    launchNote({ conductor: true, remote: true, roles: [], guidePath: '{AGENTRIX_ROUTING}' }),
    modeNote(true, '/guide.md', false, false, false),
    modeNote(true, null, true, true, false),
    routingChangeNote([{ id: 'orchestrator', name: '总指挥', kind: 'lead', enabled: true }]),
  ]) {
    assert.match(text, /only the orchestrator is on this team right now/i);
    assert.match(text, /complete tasks directly yourself, do not call start_role, and suggest roles to the owner when needed; edit_team adds them\./i);
  }
  for (const text of [modeNote(true, '/guide.md', false, false, false), launchNote({ conductor: true, roles: [], guidePath: '/guide.md' })]) {
    assert.doesNotMatch(text, /toOwner|ownerMessage|\/guide\.md/, 'a solo conductor gets no dispatch rules and no guide');
  }

  const { RoutingStore } = require('../electron/features/routing/store.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-solo-mode-'));
  const project = { id: 'p', name: 'Local', path: path.join(root, 'project') };
  const ssh = { id: 'ssh', kind: 'ssh', name: 'Remote', path: '/srv/app' };
  fs.mkdirSync(project.path);
  const store = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project, ssh], getAgents: () => ({ claude: { installed: true }, codex: { installed: true } }) });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

  assert.deepEqual(store.setRouting('template', null, { conductor: true, roles: {} }, null), { ok: true });
  for (const target of [project, ssh]) {
    const switched = store.modeNote(target, 's1', 'claude');
    assert.match(switched, /only the orchestrator is on this team right now/i);
    assert.match(switched, /do not call start_role/i);
  }

  // Enabling a role switches back to normal team routing, and removing the last worker emits the solo notice again.
  assert.equal(store.setRouting('project', 'p', { conductor: true, roles: { architect: { enabled: true } } }, null).ok, true);
  const withWorker = store.teamChange(project, 's2', '');
  assert.doesNotMatch(withWorker.note, /only the orchestrator is on this team right now/i);
  assert.equal(store.setRouting('project', 'p', { conductor: true, roles: {} }, store.seatsInfo('p').routing.digest).ok, true);
  const backToSolo = store.teamChange(project, 's2', withWorker.team);
  assert.match(backToSolo.note, /only the orchestrator is on this team right now/i);
  assert.match(backToSolo.note, /do not call start_role/i);

  // start_role refuses clearly when conductor mode is on but no worker roles are enabled (local and SSH).
  const bootstrap = path.join(root, 'bootstrap.json');
  const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
  fs.writeFileSync(bootstrap, JSON.stringify({ projectId: 'p', projectPath: project.path, sessionKey: 'k' }));
  updateBootstrapMode(bootstrap, true);
  updateDispatchSeats(bootstrap, { orchestrator: { model: 'opus', effort: 'high' } });
  for (const remote of [false, true]) {
    const { tools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: project.path, ssh: remote, engine: async () => { assert.fail('must not launch'); } });
    await assert.rejects(
      tools.start_role({ seat: 'developer', title: 'Build', brief: 'Do work', allow: ['src/**'] }),
      /Only the orchestrator is on this team right now.*complete the task directly yourself, do not call start_role, and suggest roles to the owner when needed; edit_team adds them\./i,
    );
  }

  // When the seats sidecar is missing/unreadable, start_role keeps reporting that the seat is not enabled.
  fs.rmSync(bootstrap + '.seats');
  const { tools: missingSeatsTools } = createRoleTools({ env: { AGENTRIX_BOOTSTRAP: bootstrap }, cwd: project.path, engine: async () => { assert.fail('must not launch'); } });
  await assert.rejects(
    missingSeatsTools.start_role({ seat: 'developer', title: 'Build', brief: 'Do work', allow: ['src/**'] }),
    /Seat developer is not an enabled role on this team\./,
  );
});

function fakeModeProvider(state) {
  const create = (spec, emit) => {
    const stream = createEventStream({ ...spec, transport: adapterOf(spec.agent).nativePolicy.transport }, emit);
    const runtime = {
      spec, sent: [], turns: 0,
      async open(resuming) {
        if (state.connect) runtime.bindHost = (await state.connect(spec)).bindHost;
        const providerId = resuming ? spec.providerSessionId : `${spec.agent}-fresh-${++state.seq}`;
        stream.provider(providerId);
        stream.publish('session.state', { state: 'starting', reason: null });
        if (resuming && state.replayOnResume) {
          stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'earlier ask' } }, { itemId: 'prev-1', replay: true });
          stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'earlier reply' } }, { itemId: 'prev-2', replay: true });
        }
        stream.publish('session.state', { state: 'idle', reason: null });
        return { providerSessionId: providerId };
      },
      start: () => runtime.open(false),
      resume: () => runtime.open(true),
      async prepareResume() {
        if (state.replayOnResume && spec.providerSessionId) {
          stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'earlier ask' } }, { itemId: 'prev-1', replay: true });
        }
        return { providerSessionId: spec.providerSessionId };
      },
      replayHistory: () => runtime.prepareResume(),
      async send(input) {
        if (state.rejectNext) {
          state.rejectNext = false;
          return { clientMessageId: input.clientMessageId, status: 'rejected' };
        }
        runtime.sent.push(input);
        runtime.turns++;
        const turnId = `turn-${runtime.turns}`;
        stream.turn(turnId);
        stream.publish('input.receipt', { clientMessageId: input.clientMessageId, status: 'consumed' });
        stream.publish('turn.started', { origin: input.internal ? 'automatic' : 'user', clientMessageId: input.clientMessageId });
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed',
          content: { text: input.text, clientMessageId: input.clientMessageId, ...(input.internal && { internal: true }) } }, { itemId: input.clientMessageId });
        stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'ok' } }, { itemId: `reply-${runtime.turns}` });
        stream.publish('turn.completed', { status: 'completed' });
        stream.turn(null);
        return { clientMessageId: input.clientMessageId, status: 'consumed' };
      },
      async close() { stream.publish('session.state', { state: 'stopped', reason: null }); },
      disconnect() { stream.publish('session.state', { state: 'disconnected', reason: 'connection lost' }); },
      receipt(clientMessageId, status) { stream.publish('input.receipt', { clientMessageId, status }); },
      snapshot: stream.snapshot,
      activity: () => ({ known: true, count: 0 }),
      applyRouting: async () => {},
      begin() { stream.turn('active'); stream.publish('turn.started', { origin: 'user', clientMessageId: 'active' }); },
      async interrupt() { stream.publish('turn.completed', { status: 'interrupted' }); stream.turn(null); },
    };
    state.runtimes.push(runtime);
    return runtime;
  };
  return { create, facts: () => [], onAvailabilityChange: () => () => {}, usage: { summary: () => ({}) }, credentials: { status: () => ({ saved: false }) } };
}

function trackModeDelivery(router, nativeHost) {
  const inFlight = new Set();
  const track = promise => {
    inFlight.add(promise);
    const done = () => inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  };
  const sessions = {
    ...router,
    applyRouting: (...args) => track(router.applyRouting(...args)),
  };
  const settle = async () => { while (inFlight.size) await Promise.all([...inFlight]); };
  return { sessions, tellMode: (...args) => track(nativeHost.tellMode(...args)),
    tellRemoteRouting: (...args) => track(nativeHost.tellRemoteRouting(...args)), settle };
}

async function modeSwitchFixture(t, { agent, kind = 'local', initialConductor = false, resumeId = null, replayOnResume = false, applyRemote = refreshRemoteRouting, routerOptions } = {}) {
  const { RoutingStore } = require('../electron/features/routing/store.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-mode-defer-'));
  const project = kind === 'ssh' ? { id: 'p', kind: 'ssh', name: 'Remote', path: '/srv/app', ssh: { host: 'srv' } }
    : { id: 'p', name: 'Local', path: path.join(root, 'project') };
  if (kind !== 'ssh') fs.mkdirSync(project.path);
  const bootstrapFile = kind === 'ssh' ? null : path.join(root, 'pane.json');
  const remote = kind === 'ssh' ? { connected: true, closed: false, appliedRouting: { conductor: initialConductor },
    requests: [], async request(op, body) { this.requests.push({ op, body }); return { ok: true }; } } : null;
  const sessions = new Map(), specs = new Map(), state = { seq: 0, runtimes: [], replayOnResume, rejectNext: false };
  let completionArmed = 0;
  const store = { projects: [project], findTerminal: id => id === 'pane' ? { project, record: { id: 'pane', restore: {} } } : null,
    setRestore() {}, expectCompletion() { completionArmed++; } };
  const routing = new RoutingStore({ dataDir: path.join(root, 'profile'), guideFile: path.join(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }) });
  const provider = fakeModeProvider(state);
  const rooms = createRoomHistory({ userData: root, memory: { openProjectMemory: async () => ({ available: true }) },
    findTerminal: store.findTerminal, getSession: id => sessions.get(id), report: assert.fail });
  let presentation;
  const roomHost = createRoomHost({ history: rooms, memory: { openProjectMemory: async () => ({ available: true }) },
    routing: () => routing, send() {}, report: assert.fail, translate: s => s,
    claimModeNote: (...args) => presentation.claimModeNote?.(...args) });
  const seatOf = { claude: { model: 'claude-opus-4-6', effort: 'high' }, codex: { model: 'gpt-5.4', effort: 'high' }, agy: { model: 'gemini-3.1-pro', effort: 'high' } }[agent];
  const deps = { sessions, nativeSpecs: specs, store, routing, rooms, roomHost, adapterOf, randomUUID, report: assert.fail, directory: root,
    send() {}, broadcast() {}, scheduleState() {}, findProject: () => project, path,
    writeSeatMap: () => '', startupNote: () => '', READING_NOTE: '', handoffFile: () => '',
    updateDispatchLaunchSeats() {}, updateDispatchSeats() {}, updateBootstrapLead() {},
    activateNative(spec) { specs.set(spec.terminalId, spec); },
    structuredEvent(id, event) {
      if (event.type === 'turn.started' && event.payload.origin === 'user') store.expectCompletion(project.id);
      if (event.type === 'session.state' && event.payload.state === 'disconnected') Object.assign(sessions.get(id), { status: 'exited', cliActive: false });
      const spec = specs.get(id);
      if (!sessions.has(id) || sessions.get(id).nativeRuntimeSessionId !== event.runtimeSessionId) {
        const s = { terminalId: id, projectId: project.id, agent: spec.agent, sessionId: spec.sessionId, skillSessionId: spec.skillSessionId,
          nativeStructured: true, nativeSpec: spec, nativeRuntimeSessionId: event.runtimeSessionId, cliActive: true, status: 'codex',
          bootstrapFile, remoteConnection: remote };
        sessions.set(id, s);
      }
      deps.roleInputEvent?.(sessions.get(id), event);
    },
    nativeSpec(id, selected, resume, validateOnly) {
      if (validateOnly) return;
      const sessionId = randomUUID();
      routing.launch(project, kind === 'ssh', sessionId, { agent: selected, started: true, spec: seatOf });
      if (remote) remote.appliedRouting = routing.seatsInfo(project.id);
      const spec = { agent: selected, owner: 'gui', kind, projectId: project.id, terminalId: id, cwd: project.path, ...seatOf,
        sessionId, sessionKey: 'k', bootstrapFile, providerSessionId: resume ? resumeId : null };
      specs.set(id, spec);
      return spec;
    } };
  const { leadSwitchTarget, prepareSwitchEnvironment } = createHostInputs(deps);
  deps.prepareSwitchEnvironment = prepareSwitchEnvironment;
  const nativeHost = createNativeHost(deps);
  const router = createRouter({ ...nativeHost.nativeRouterOptions(root, provider, provider, { agy: provider }), claude: provider,
    chooseSwitchTarget: leadSwitchTarget, reconnectOptions: { delays: [0] }, settings: { get: () => ({}) }, ...routerOptions });
  const delivery = trackModeDelivery(router, nativeHost);
  deps.nativeSessions = delivery.sessions;
  presentation = createSessionPresentation({
    adapterOf, sessions, store, routing, nativeSessions: delivery.sessions, report: assert.fail, refreshRemoteRouting: applyRemote,
    updateDispatchSeats, updateBootstrapMode, updateBootstrapLead: () => {}, send() {}, t: s => s,
    tellMode: delivery.tellMode, tellRemoteRouting: delivery.tellRemoteRouting,
  });
  const save = async (conductor, roles = { backend: { enabled: true } }) => {
    const digest = routing.seatsInfo(project.id).routing.digest ?? null;
    assert.equal(routing.setRouting('project', project.id, { conductor, roles: { orchestrator: seatOf, ...roles } }, digest).ok, true);
    await presentation.refreshRoutingNotes(new Set(), project.id);
    await delivery.settle();
  };
  assert.equal(routing.setRouting('project', project.id, { conductor: initialConductor, roles: { orchestrator: seatOf } }, null).ok, true);
  if (bootstrapFile) updateBootstrapMode(bootstrapFile, initialConductor);
  const opened = await router.start('pane', { agent, resume: !!resumeId });
  t.after(async () => { await router.close(); await rooms.flush(); routing.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    router, save, state, sessions, remote, opened, routing, project, deps,
    runtime: () => state.runtimes.at(-1),
    completionArmed: () => completionArmed,
    sendOwner: (text, id = randomUUID()) => router.send('pane', sessions.get('pane').nativeRuntimeSessionId, { clientMessageId: id, text }, 'owner'),
  };
}

function connectSsh(f, RemoteConnection) {
  const deps = { ...f.deps, RemoteConnection, startupNote, prepareAskpass: () => '', createRemoteCodexProcess() {}, createRemoteAgyProcess() {} };
  f.state.connect = spec => launchRemote(deps, spec, {});
}

async function sshHandback(t, routerOptions) {
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'ssh', initialConductor: true, routerOptions });
  const h = f.deps, s = h.sessions.get('pane'), id = randomUUID();
  Object.assign(h, createRoleNotices(h), createNativeHost(h));
  s.reportedThreadId = f.router.providerSessionId('pane');
  return { ...f, s, id, end: () => h.roleEnded(s, f.project, { type: 'dispatch-end', id, reason: 'exit', exitCode: 0 }) };
}

async function transferDraft(router) {
  const { changeId } = router.switchState('pane');
  const handoff = { changeId, draft: { version: 0, text: '', images: [], undelivered: [] } };
  router.answer('pane', router.snapshot('pane').runtimeSessionId, 'draft', { handoff });
  await router.settled();
}

test('a reversible SSH lead switch holds a known thread’s end until rollback wakes that thread once', async t => {
  let target;
  const f = await sshHandback(t, { chooseSwitchTarget: () => target, prepareConversation() {},
    prepareHandoff: () => ({ handoffFile: __filename }), sendSwitchHandoff() {} });
  target = { agent: 'agy', path: 'native', model: 'gemini-3.1-pro' };
  await f.router.reconcileLead(f.project.id, new Set(['pane']));
  await f.end();
  await transferDraft(f.router);
  // A rebind flush can happen before the first owner input even when the router defers its own flush.
  await f.end();
  assert.equal(f.deps.pendingRoleEnds('pane')?.size, 1);
  f.runtime().disconnect();
  await f.router.settled();
  await transferDraft(f.router);
  assert.deepEqual([f.router.providerSessionId('pane'), f.state.runtimes.map(rt => rt.sent.map(msg => msg.clientMessageId))],
    [f.s.reportedThreadId, [[], [], [f.id]]]);
});

test('/new rejects an earlier SSH handback even when the provider returns the same thread id', async t => {
  const f = await sshHandback(t), refused = Promise.withResolvers();
  f.deps.dispatchRefused = r => refused.resolve(r.id);
  f.deps.nativeSessions = { ...f.router, awaitingLeadInput: () => true };
  await f.end();
  f.deps.nativeSessions = f.router;
  f.state.seq = 0;
  await f.router.newConversation('pane', f.s.nativeRuntimeSessionId);
  await f.sendOwner('new');
  assert.deepEqual([f.router.providerSessionId('pane'), await refused.promise, f.runtime().sent.map(msg => msg.text)], [f.s.reportedThreadId, f.id, ['new']]);
  const store = { settings: {}, findTerminal: () => ({ record: { restore: { agent: 'codex', threadId: f.s.reportedThreadId } } }) };
  const restarted = createHostInputs({ ...f.deps, store, routing: null, sessions: new Map(), nativeSpecs: new Map() }).nativeSpec('pane', 'codex', true);
  assert.ok(restarted.leadScope && restarted.leadScope === f.sessions.get('pane').nativeSpec.leadScope);
});

for (const order of ['event first', 'no id', 'after refusal']) test(`a lost SSH queue before turn start can be delivered on the next turn (${order})`, async t => {
  const f = await sshHandback(t), runtime = f.runtime(), send = runtime.send, attempts = [];
  runtime.send = async input => {
    if (!input.internal) return send(input);
    const key = input.clientMessageId;
    attempts.push(key);
    if (attempts.length === 1 && order === 'after refusal') {
      runtime.receipt(key, 'rejected');
      return { status: 'rejected', clientMessageId: key };
    }
    if (attempts.length === (order === 'after refusal' ? 2 : 1)) {
      runtime.receipt(key, 'unknown');
      return order === 'no id' ? { status: 'unknown' } : { status: 'queued', clientMessageId: key };
    }
    return send(input);
  };
  await f.end();
  if (order === 'after refusal') await f.sendOwner('continue');
  await f.sendOwner('next');
  await f.sendOwner('again');
  assert.deepEqual([new Set(attempts).size, runtime.sent.filter(m => m.internal).length, f.deps.hasRoleNotice('pane', { kind: 'finished', id: f.id })],
    [order === 'after refusal' ? 3 : 2, 1, true]);
});

for (const prior of [true, false]) test(`enabling conductor mode wakes a restored batch of failed starts once (prior input: ${prior})`, async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', initialConductor: true }), h = f.deps, s = f.sessions.get('pane');
  if (prior) await f.sendOwner('begin');
  await f.save(false, {});
  s.sessionKey = s.nativeSpec.sessionKey;
  s.bootstrapFile = s.nativeSpec.bootstrapFile = path.join(fs.mkdtempSync(path.join(h.directory, 'runtime-')), 'pane.json');
  fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: 'pane', projectPath: f.project.path, sessionKey: s.sessionKey }), { mode: 0o600 });
  updateBootstrapMode(s.bootstrapFile, false);
  const ids = Array.from({ length: 4 }, randomUUID), batch = { id: randomUUID(), members: ids };
  s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, f.router.providerSessionId('pane')).id;
  await leadRunRegistry(s.bootstrapFile, h.directory, new Map(), Date.now).save(ids.map((id, i) => ({ id, batch, cwd: f.project.path, calledAt: i + 1 })));
  h.readRoleReceipt = async () => ({ settled: true, startFailed: { code: 'timeout' }, exitCode: 1 });
  Object.assign(h, createRoleNotices(h), createNativeHost(h));
  await h.leadTurnEnded(s.nativeSpec, batch.id);
  assert.equal(h.pendingRoleEnds('pane')?.size, 1);
  await f.save(true, {});
  await f.save(true, {});
  assert.deepEqual([h.pendingRoleEnds('pane'), f.runtime().sent.filter(m => ids.every(id => m.text.includes(id))).length], [undefined, 1]);
});

test('SSH reconnect opens with the saved team and the original launch seats without resending the guide', async t => {
  const f = await modeSwitchFixture(t, { kind: 'ssh', agent: 'codex', initialConductor: true });
  const initial = f.routing.launch(f.project, true, f.runtime().spec.sessionId, { agent: 'codex', started: true });
  await f.save(true, { developer: { enabled: true } });
  const saved = f.remote.requests[0].body, opened = [], writes = [];
  connectSsh(f, class {
    constructor(_, options) { opened.push(options); }
    connected = true;
    ready = Promise.resolve({ cwd: f.project.path });
    async request(op) { writes.push(op); }
  });
  for (let turn = 0; turn < 3; turn++) {
    await f.sendOwner('continue');
    f.runtime().disconnect();
    await f.router.settled();
  }
  assert.equal(opened.length, 3);
  assert.deepEqual(writes, []);
  for (const { claudeLead, guide, readingNote } of opened) {
    assert.deepEqual(claudeLead.launchSeatsMap, initial.agentSeats);
    assert.equal(guide.key, saved.guide.key);
    assert.match(readingNote, /developer = /);
  }
});

test('SSH reconnect opens only the new lead with the latest workers when the owner saves another CLI', async t => {
  const f = await modeSwitchFixture(t, { kind: 'ssh', agent: 'codex', initialConductor: true,
    routerOptions: { prepareHandoff: () => ({ handoffFile: __filename }), sendSwitchHandoff() {} } });
  const source = { model: 'gpt-6.2-sol', effort: 'medium', fast: 'ultrafast' };
  await f.save(true, { orchestrator: source });
  await f.sendOwner('first');
  const guides = [], writes = [];
  connectSsh(f, class {
    constructor(_, { guide, nativeAgent }) {
      guides.push(guide.text);
      this.ready = Promise.resolve({ cwd: f.project.path, nativeAgent });
    }
    connected = true;
    async request(op, { guide }) { writes.push([op, guide.text, !!this.routingPending]); }
  });
  const orchestrator = { model: 'gemini-3.1-pro', effort: 'high' };
  f.runtime().disconnect();
  await f.save(true, { orchestrator, reviewer: { enabled: true, model: 'sonnet', effort: 'high' } });
  await f.router.settled();
  await transferDraft(f.router);
  assert.deepEqual([f.router.switchState('pane').outcome, guides.length], ['switched', 1]);
  assert.match(guides[0], /^\| orchestrator \|.*Antigravity.*\| gemini-3\.1-pro · high \| this session \|/m);
  assert.match(guides[0], /^\| reviewer \|.*\| sonnet · high \|/m);
  assert.deepEqual(writes, []);
  await f.save(true, { orchestrator, developer: { enabled: true } });
  assert.deepEqual(writes.map(([op, text, pending]) => [op, text.includes('gemini-3.1-pro · high | this session'), pending]), [['claude-lead', true, true]]);
});

for (const change of ['seat', 'mode', 'guide', 'lead', 'unchanged']) test(`SSH reconnect reconciles saves made between open and ready (${change})`, async t => {
  const f = await modeSwitchFixture(t, { kind: 'ssh', agent: 'codex', initialConductor: true });
  const reviewer = model => ({ reviewer: { enabled: true, model, effort: 'high' } });
  const sonnet = 'claude-sonnet-4-6', opus = 'claude-opus-4-6';
  await f.save(true, reviewer(sonnet));
  const opened = Promise.withResolvers(), ready = Promise.withResolvers(), writes = [];
  class Channel {
    constructor(_, { claudeLead, guide }) {
      this.guide = guide;
      this.ready = ready.promise;
      opened.resolve({ channel: this, claudeLead });
    }
    connected = true;
    async request(op, { claudeLead, guide }) { this.guide = guide; writes.push([op, claudeLead, guide?.key, !!this.routingPending]); }
  }
  connectSsh(f, Channel);
  f.runtime().disconnect();
  const { channel, claudeLead } = await opened.promise;
  assert.equal(claudeLead.seatsMap.reviewer.model, sonnet);
  const orchestrator = { model: 'gpt-6.2-sol', effort: 'medium', fast: 'ultrafast' };
  if (change === 'lead') await f.save(true, { ...reviewer(sonnet), orchestrator });
  else {
    await f.save(true, reviewer(opus));
    if (change === 'guide') f.routing.routingNote = () => 'Give review more weight.';
    if (change !== 'seat') await f.save(change !== 'mode', reviewer(sonnet));
  }
  ready.resolve({ cwd: f.project.path });
  await f.router.settled();
  const remote = f.sessions.get('pane').remoteConnection;
  if (change === 'lead') {
    assert.notEqual(remote, channel, 'a model change replaces the opening channel with one carrying the new guide');
    assert.equal(f.runtime().spec.model, orchestrator.model);
    assert.match(remote.guide.text, /^\| orchestrator \|.*Codex.*\| gpt-6\.2-sol · medium · ultrafast \| this session \|/m);
  }
  const latest = { seatsMap: f.routing.dispatchSeats('p'), conductor: change !== 'mode' };
  const guideKey = f.routing.remoteGuide('p', 'codex', f.sessions.get('pane').nativeSpec)?.key;
  assert.deepEqual(writes, change === 'unchanged' || change === 'lead' ? [] : [['claude-lead', latest, guideKey, true]]);
  assert.deepEqual([remote.appliedRouting.effective.reviewer.model, remote.appliedRouting.conductor, !!remote.routingPending],
    [change === 'seat' ? opus : sonnet, change !== 'mode', false]);
});

test('SSH reconnect restores missing role definitions after a failed write without another save', async t => {
  const f = await modeSwitchFixture(t, { kind: 'ssh', agent: 'codex', initialConductor: true });
  const opened = Promise.withResolvers(), ready = Promise.withResolvers(), writes = [];
  class Channel {
    constructor(_, { claudeLead, guide }) {
      this.seats = claudeLead.seatsMap;
      this.guide = guide;
      this.ready = ready.promise;
      opened.resolve(this);
    }
    connected = true;
    onExit(cancel) { this.exit = cancel; return { dispose() {} }; }
    async request(op, { guide }) {
      writes.push([op, !!this.routingPending]);
      if (writes.length === 1) throw new Error('disconnected before write');
      this.guide = guide;
    }
  }
  connectSsh(f, Channel);
  f.runtime().disconnect();
  const first = await opened.promise;
  await f.save(true, { developer: { enabled: true } });
  ready.resolve({ cwd: f.project.path });
  await f.router.settled();
  assert.ok(first.routingPending);
  await f.sendOwner('continue');
  first.exit();
  f.runtime().disconnect();
  await f.router.settled();
  const next = f.sessions.get('pane').remoteConnection;
  assert.ok(next.guide.text.includes('<!-- agentrix:role:' + next.seats.developer.card + ' '));
  assert.deepEqual([writes, !!next.routingPending], [[['claude-lead', true]], false]);
});

test('overlapping SSH saves tell the lead each applied mode once', async t => {
  const replies = [];
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'ssh', initialConductor: true,
    applyRemote(remote, refresh, info, { changed }) {
      const reply = Promise.withResolvers();
      replies.push(reply.resolve);
      return reply.promise.then(() => { remote.appliedRouting = info; changed(true); });
    } });
  await f.sendOwner('first');
  f.runtime().begin();
  const saves = [f.save(false), f.save(true), f.save(false), f.save(false)];
  for (const [index, reply] of replies.entries()) { reply(); await saves[index]; }
  assert.deepEqual(f.runtime().sent.slice(1).map(input => /in conductor mode:/.test(input.text)), [false, true, false]);
  assert.match(f.runtime().sent[1].text, /stopped your running turn to apply this: carry that work on in this mode/);
});

test('switching SSH mode back during the interrupt resumes once and leaves the next idle change idle', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'ssh', initialConductor: true,
    applyRemote(remote, refresh, info, { changed }) { remote.appliedRouting = info; changed(true); } });
  await f.sendOwner('first');
  const runtime = f.runtime(), interrupt = runtime.interrupt, stopping = Promise.withResolvers(), resume = Promise.withResolvers();
  runtime.begin();
  runtime.interrupt = async () => { stopping.resolve(); await resume.promise; await interrupt(); };
  const off = f.save(false, {});
  await stopping.promise;
  const on = f.save(true, {});
  resume.resolve();
  await Promise.all([off, on]);
  await f.save(false, {});
  assert.deepEqual(runtime.sent.slice(1).map(input => [/in conductor mode/.test(input.text), /stopped your running turn/.test(input.text)]),
    [[true, true], [false, false]]);
});

test('a deferred SSH mode note uses the applied mode and team while a later save is pending', async t => {
  const f = await modeSwitchFixture(t, { agent: 'claude', kind: 'ssh' });
  await f.save(true, {});
  const reply = Promise.withResolvers();
  f.remote.request = () => reply.promise;
  const saving = f.save(false);
  await f.sendOwner('first');
  reply.resolve({ ok: true });
  await saving;
  assert.match(f.runtime().sent[0].roomNote, /in conductor mode.*only the orchestrator is on this team right now/i);
});

test('an SSH owner input takes the saved team before the channel confirms the write', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'ssh', initialConductor: true });
  const reply = Promise.withResolvers();
  f.remote.request = () => reply.promise;
  const saving = f.save(true, { reviewer: { enabled: true } });
  await f.sendOwner('first');
  reply.resolve({ ok: true });
  await saving;
  await f.sendOwner('again');
  assert.match(f.runtime().sent[0].roomNote, /reviewer = /);
  assert.equal(f.runtime().sent[1].roomNote, undefined);
});

for (const kind of ['local', 'ssh']) {
  for (const agent of ['claude', 'codex', 'agy']) {
    test(`${kind} ${agent} lead with no conversation defers mode switch until first owner message (final mode, once), then switches live once conversation exists`, async t => {
      const f = await modeSwitchFixture(t, { agent, kind, initialConductor: false });
      assert.equal(f.runtime().sent.length, 0);

      // Toggle conductor mode on -> off -> on before any conversation: no turn starts and completion is never armed.
      await f.save(true, { backend: { enabled: true } });
      await f.save(false, { backend: { enabled: true } });
      await f.save(true, { backend: { enabled: true } });
      assert.equal(f.runtime().sent.length, 0, 'mode switches before conversation must not send a message');
      assert.equal(f.runtime().turns, 0, 'mode switches before conversation must not start a model turn');
      assert.equal(f.completionArmed(), 0, 'idle mode switches must not arm completion');

      // A rejected first send restores the pending mode note for the retry.
      f.state.rejectNext = true;
      assert.equal((await f.sendOwner('hello')).status, 'rejected');
      assert.equal(f.runtime().sent.length, 0);

      // First accepted owner message carries the final conductor mode note (with enabled team roles, not solo).
      assert.equal((await f.sendOwner('hello')).status, 'consumed');
      assert.equal(f.runtime().sent.length, 1);
      assert.equal(f.runtime().sent[0].text, 'hello');
      assert.match(f.runtime().sent[0].roomNote, /owner has just switched this conversation's mode.*in conductor mode:/);
      assert.doesNotMatch(f.runtime().sent[0].roomNote, /only the orchestrator is on this team right now/i);

      // Second owner message does not repeat the mode note.
      assert.equal((await f.sendOwner('second')).status, 'consumed');
      assert.equal(f.runtime().sent.length, 2);
      assert.equal(f.runtime().sent[1].roomNote, undefined);

      // Now that the lead has a conversation, switching mode sends a system message and starts one reply turn as before.
      const before = f.runtime().turns;
      await f.save(false, { backend: { enabled: true } });
      assert.equal(f.runtime().turns, before + 1);
      assert.equal(f.runtime().sent.at(-1).internal, true);
      assert.match(f.runtime().sent.at(-1).text, /owner has just switched this conversation's mode.*in native mode:/);
    });
  }
}

for (const kind of ['local', 'ssh']) {
  for (const agent of ['claude', 'agy']) {
    test(`${kind} ${agent} conductor hears roles enabled after its mode with the next owner message, once, without a turn of its own`, async t => {
      const f = await modeSwitchFixture(t, { agent, kind, initialConductor: false });
      await f.sendOwner('hello');
      await f.save(true, {});
      assert.match(f.runtime().sent.at(-1).text, /only the orchestrator is on this team right now/i, 'the mode came with no roles');
      const turns = f.runtime().turns, sent = f.runtime().sent.length;
      await f.save(true, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } });
      assert.equal(f.runtime().turns, turns, 'a change of roles never starts a turn');
      assert.equal(f.runtime().sent.length, sent);
      await f.sendOwner('请让审查角色只回复 ok');
      const note = f.runtime().sent.at(-1).roomNote;
      assert.match(note, /this is your team as it stands now\. .*reviewer = 审查 \(read-only\): /);
      assert.match(note, /toOwner: true/, 'the first role brings the conductor rules');
      assert.match(note, /start_role/);
      assert.doesNotMatch(note, /do not call start_role/);
      await f.save(true, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } });
      await f.sendOwner('again');
      assert.equal(f.runtime().sent.at(-1).roomNote, undefined, 'the same team is not told twice');
    });
  }
}

test('a queued note needs a delivery receipt and an unconfirmed one leaves the old team known', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', initialConductor: true });
  await f.save(true, { reviewer: { enabled: true } });
  const runtime = f.runtime(), id = randomUUID(), send = runtime.send;
  runtime.send = async input => { runtime.sent.push(input); return { status: 'queued' }; };
  await f.sendOwner('pending', id);
  runtime.send = send;
  runtime.receipt(id, 'unknown');
  await f.sendOwner('next');
  await f.sendOwner('again');
  assert.deepEqual(runtime.sent.map(input => !!input.roomNote), [true, true, false]);
});

for (const initialConductor of [false, true]) test('a queued replacement carries the first rules once after a written ' +
  (initialConductor ? 'team' : 'mode') + ' note is rejected', async t => {
  const f = await modeSwitchFixture(t, { agent: 'agy', initialConductor });
  await f.sendOwner('start');
  const runtime = f.runtime(), send = runtime.send, reviewer = { reviewer: { enabled: true } };
  runtime.send = async input => { runtime.sent.push(input); return { status: 'queued' }; };
  await f.save(true, reviewer);
  if (initialConductor) await f.sendOwner('review');
  const first = runtime.sent.at(-1);
  assert.match(first.roomNote ?? first.text, /in conductor mode.*reviewer = .*toOwner: true/);
  runtime.receipt(first.clientMessageId, 'delivered');
  await f.save(true, { developer: { enabled: true } });
  await f.sendOwner('develop');
  runtime.receipt(first.clientMessageId, 'rejected');
  runtime.receipt(runtime.sent.at(-1).clientMessageId, 'consumed');
  runtime.send = send;
  await f.sendOwner('again');
  await f.save(true, reviewer);
  await f.sendOwner('review again');
  const words = /owner has just switched|in conductor mode|(?:reviewer|developer) =|toOwner: true/g;
  const full = [...(initialConductor ? [] : ['owner has just switched']), 'in conductor mode', 'developer =', 'toOwner: true'];
  assert.deepEqual(runtime.sent.slice(2).map(input => input.roomNote?.match(words)), [full, undefined, ['reviewer =']]);
});

for (const native of [false, true]) test(`a pending return from ${native ? 'native mode' : 'solo'} keeps the next team's rules complete`, async t => {
  const f = await modeSwitchFixture(t, { agent: 'agy', initialConductor: true });
  const reviewer = { reviewer: { enabled: true } }, runtime = f.runtime(), send = runtime.send;
  await f.save(true, reviewer);
  await f.sendOwner('begin');
  runtime.send = async input => { runtime.sent.push(input); return { status: 'delivered' }; };
  await f.save(!native, {});
  if (!native) await f.sendOwner('solo');
  await f.save(true, reviewer);
  if (!native) await f.sendOwner('review');
  await f.save(true, { developer: { enabled: true } });
  await f.sendOwner('develop');
  const [, leaving, returning, next] = runtime.sent;
  runtime.receipt(leaving.clientMessageId, 'consumed');
  runtime.receipt(returning.clientMessageId, 'rejected');
  runtime.receipt(next.clientMessageId, 'consumed');
  runtime.send = send;
  await f.sendOwner('again');
  assert.deepEqual(next.roomNote.match(/owner has just switched|developer =|toOwner: true/g), [...(native ? ['owner has just switched'] : []), 'developer =', 'toOwner: true']);
  assert.equal(runtime.sent.at(-1).roomNote, undefined);
});

async function overlappingNotes(t) {
  const f = await modeSwitchFixture(t, { agent: 'codex', initialConductor: true });
  const runtime = f.runtime(), send = runtime.send, first = randomUUID(), second = randomUUID();
  runtime.send = async input => { runtime.sent.push(input); return { status: 'queued' }; };
  const reviewer = { reviewer: { enabled: true } }, developer = { developer: { enabled: true } };
  await f.save(true, reviewer);
  await f.sendOwner('first', first);
  await f.save(true, developer);
  await f.sendOwner('second', second);
  runtime.send = send;
  return { f, runtime, first, second, reviewer, developer };
}

test('overlapping notes keep their own receipts and a late rejection restores the preceding delivery', async t => {
  const { f, runtime, first, second, reviewer, developer } = await overlappingNotes(t);
  runtime.receipt(first, 'delivered');
  runtime.receipt(second, 'delivered');
  runtime.receipt(first, 'consumed');
  await f.sendOwner('unchanged');
  runtime.receipt(second, 'rejected');
  await f.save(true, reviewer);
  await f.sendOwner('previous');
  await f.save(true, developer);
  await f.sendOwner('retry');
  assert.deepEqual(runtime.sent.map(input => input.roomNote?.match(/(reviewer|developer) = /)?.[1]),
    ['reviewer', 'developer', undefined, undefined, 'developer']);
});

for (const reverse of [false, true]) test('rejecting both delivered notes restores the launch team, ' + (reverse ? 'newest' : 'oldest') + ' first', async t => {
  const { f, runtime, first, second, reviewer } = await overlappingNotes(t);
  const order = reverse ? [second, first] : [first, second];
  await f.sendOwner('pending');
  for (const id of order) runtime.receipt(id, 'delivered');
  await f.sendOwner('unchanged');
  for (const id of order) runtime.receipt(id, 'rejected');
  await f.save(true, reviewer);
  await f.sendOwner('retry');
  await f.sendOwner('again');
  assert.deepEqual(runtime.sent.map(input => input.roomNote?.match(/(reviewer|developer) = /)?.[1]),
    ['reviewer', 'developer', undefined, undefined, 'reviewer', undefined]);
});

test('the last delivery before the bounded history becomes the baseline when all 256 later notes are rejected', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', initialConductor: true });
  const runtime = f.runtime(), send = runtime.send, ids = [];
  runtime.send = async ({ clientMessageId }) => { ids.push(clientMessageId); return { status: 'delivered' }; };
  for (let i = 0; i <= 256; i++) {
    await f.save(true, { [i % 2 ? 'developer' : 'reviewer']: { enabled: true } });
    await f.sendOwner('change');
  }
  runtime.send = send;
  for (const id of ids.slice(1)) runtime.receipt(id, 'rejected');
  await f.sendOwner('unchanged');
  assert.equal(runtime.sent.at(-1).roomNote, undefined);
  runtime.receipt(ids[0], 'rejected');
  await f.sendOwner('retry');
  await f.sendOwner('again');
  assert.deepEqual(runtime.sent.slice(-2).map(input => input.roomNote?.match(/reviewer =|toOwner: true/g)), [['reviewer =', 'toOwner: true'], undefined]);
});

test('an evicted native mode notice still requires a complete return to conductor mode after 259 deliveries', async t => {
  const f = await modeSwitchFixture(t, { agent: 'agy', initialConductor: true }), rt = f.runtime(), send = rt.send;
  await f.save(true, { reviewer: { enabled: true } });
  await f.sendOwner('start');
  rt.send = async input => { rt.sent.push(input); return { status: 'delivered' }; };
  await f.save(false, {});
  for (let i = 0; i < 258; i++) {
    await f.save(true, { [i % 2 ? 'developer' : 'reviewer']: { enabled: true } });
    if (i) await f.sendOwner('change');
  }
  const notes = rt.sent.slice(1);
  rt.receipt(notes[0].clientMessageId, 'consumed');
  for (const note of notes.slice(1, -1)) rt.receipt(note.clientMessageId, 'rejected');
  rt.receipt(notes.at(-1).clientMessageId, 'consumed');
  rt.send = send;
  await f.sendOwner('again');
  assert.match(notes.at(-1).roomNote, /owner has just switched.*developer = .*toOwner: true/);
  assert.deepEqual([notes.length, rt.sent.at(-1).roomNote], [259, undefined]);
});

test('a conductor started with its roles hears a role added later', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'local', initialConductor: true });
  // The launch the host froze for the conversation is the team the lead was told.
  await f.sendOwner('hello');
  assert.equal(f.runtime().sent.at(-1).roomNote, undefined);
  await f.save(true, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } });
  await f.sendOwner('next');
  assert.match(f.runtime().sent.at(-1).roomNote, /this is your team as it stands now\. .*reviewer = /);
});

test('toggling conductor mode on then off before the first message delivers only the final native mode note once', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'local', initialConductor: false });
  await f.save(true);
  await f.save(false);
  assert.equal(f.runtime().turns, 0);
  await f.sendOwner('first');
  assert.equal(f.runtime().sent.length, 1);
  assert.match(f.runtime().sent[0].roomNote, /owner has just switched this conversation's mode.*in native mode:/);
  assert.doesNotMatch(f.runtime().sent[0].roomNote, /in conductor mode/);
  await f.sendOwner('second');
  assert.equal(f.runtime().sent[1].roomNote, undefined);
});

test('a resumed lead conversation still replies automatically on mode switch across Claude, Codex, and Antigravity (local and SSH)', async t => {
  const cases = [
    { agent: 'claude', kind: 'local', replayOnResume: false },
    { agent: 'claude', kind: 'ssh', replayOnResume: true },
    { agent: 'codex', kind: 'local', replayOnResume: true },
    { agent: 'codex', kind: 'ssh', replayOnResume: true },
    { agent: 'agy', kind: 'local', replayOnResume: true },
    { agent: 'agy', kind: 'ssh', replayOnResume: true },
  ];
  for (const entry of cases) {
    const f = await modeSwitchFixture(t, { ...entry, initialConductor: false, resumeId: '00000000-0000-4000-8000-000000000001' });
    await f.save(true);
    assert.equal(f.runtime().turns, 1, `${entry.kind} ${entry.agent} resumed session must reply once on mode switch`);
    assert.equal(f.runtime().sent[0].internal, true);
    assert.match(f.runtime().sent[0].text, /in conductor mode:/);
  }
});

test('a fresh /new conversation after prior messages defers mode switches until its first owner message', async t => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const f = await modeSwitchFixture(t, { agent, kind: 'local', initialConductor: false });
    await f.sendOwner('old message');
    assert.equal(f.runtime().turns, 1);
    await f.router.newConversation('pane', f.sessions.get('pane').nativeRuntimeSessionId);
    await f.save(true);
    assert.equal(f.runtime().turns, 0, `${agent} /new conversation has no messages and must not start a turn`);
    await f.sendOwner('new message');
    assert.equal(f.runtime().sent.length, 1);
    assert.match(f.runtime().sent[0].roomNote, /in conductor mode:/);
    await f.sendOwner('follow up');
    assert.equal(f.runtime().sent[1].roomNote, undefined);
  }
});
