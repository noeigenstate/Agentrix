const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { updateBootstrapMode, updateDispatchSeats } = require('../electron/features/terminal-events/bootstrap-file.cjs');
const { modeNote, launchNote, routingChangeNote } = require('../electron/features/routing/mode-notes.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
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
  assert.match(conductor, /Everyone is in the same project group chat\. After a start that does not pass the task through, address each assigned role directly with @role/);
  assert.match(conductor, /After a toOwner start, say nothing and address no one\./);
  assert.match(conductor, /@前端, @后端, or @Frontend.*in one or two sentences to state the task and end the turn immediately\./);
  assert.match(conductor, /Do not report to the owner in the third person that you launched a role, and do not repeat model names, effort, or fast settings\./);
  assert.doesNotMatch(conductor, /tell the owner what you launched/);
  assert.match(conductor, /Agentrix notifies you when a role finishes or waits for input\./);
  assert.doesNotMatch(modeNote(true, '/remote/guide.md', true), /local Claude Code terminal/);
  assert.match(native, /in native mode/);
  assert.doesNotMatch(native, /model-routing|start_role/);
  assert.doesNotMatch(modeNote(true, undefined), /read and follow|when you need them/);
});

test('conductor startup and mode switching both give the lead the role escalation rules', () => {
  const startup = conductor => launchNote({ conductor });
  for (const text of [startup(true), modeNote(true)]) {
    assert.match(text, /Read needsDecision from role_result\. Decide each listed question and continue or restart the role with your decision/);
    assert.match(text, /Ask the owner only about irreversible or outward-facing actions.+or product decisions they have not delegated/);
    assert.match(text, /Ask once with options and a recommendation/);
    assert.match(text, /You hold commits, pushes, releases and secrets\. Roles work within their allowed files and can run commands and tests; they must never commit, push, or run git reset --hard\. Read-only roles must leave project files untouched/);
    assert.match(text, /Ask implementation roles for simple functional checks only\. Send one independent check only for a risky change, /);
    assert.match(text, /Send only blocking problems back to the builder; list non-blocking suggestions as open items for the owner\. For each needsApproval/);
    assert.match(text, /For each needsApproval entry in role_result, do the refused action yourself if allowed, or ask the owner once and restart the role with a wider allowance if approved/);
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
  assert.deepEqual(save(orchestrator), { ok: true });
  const solo = store.teamChange(project, 'session', undefined);
  assert.deepEqual(solo, { team: '', note: null }, 'a conversation with no start of its own knows the team it has');
  assert.deepEqual(save(orchestrator, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } }), { ok: true });
  const first = store.teamChange(project, 'session', solo.team);
  assert.match(first.note, /^Agentrix: the owner changed this team's roles\. These seats replace the ones you were told before, including the table in the routing guide: see below\. /);
  assert.match(first.note, /in conductor mode: forget how you used to work.*Your team \(seat = name \(permissions\): duty\): reviewer = 审查 \(read-only\): /);
  assert.doesNotMatch(first.note, /orchestrator =|claude-haiku|claude-fable/, 'the table lists workers without models');
  assert.doesNotMatch(first.note, /only the orchestrator is on this team/i);
  assert.equal(store.teamChange(project, 'session', first.team).note, null, 'an unchanged team is not told again');
  assert.deepEqual(save({ ...orchestrator, effort: 'high' }, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } }), { ok: true });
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
    assert.match(text, /complete tasks directly yourself, do not call start_role, and suggest that the owner add roles from the role library/i);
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
  assert.deepEqual(store.setRouting('project', 'p', { conductor: true, roles: { architect: { enabled: true } } }, null), { ok: true });
  const withWorker = store.teamChange(project, 's2', '');
  assert.doesNotMatch(withWorker.note, /only the orchestrator is on this team right now/i);
  assert.deepEqual(store.setRouting('project', 'p', { conductor: true, roles: {} }, store.seatsInfo('p').routing.digest), { ok: true });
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
      /Only the orchestrator is on this team right now.*complete the task directly yourself, do not call start_role, and suggest that the owner add roles from the role library/i,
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
      snapshot: stream.snapshot,
      activity: () => ({ known: true, count: 0 }),
      applyRouting: async () => {},
      interrupt: async () => {},
    };
    state.runtimes.push(runtime);
    return runtime;
  };
  return { create, facts: () => [], onAvailabilityChange: () => () => {}, usage: { summary: () => ({}) }, credentials: { status: () => ({ saved: false }) } };
}

function trackModeDelivery(router, nativeHost) {
  const inFlight = new Set(), awaitingSend = [];
  const track = promise => {
    inFlight.add(promise);
    const done = () => inFlight.delete(promise);
    promise.then(done, done);
    return promise;
  };
  const expectModeSend = () => {
    const wait = Promise.withResolvers();
    awaitingSend.push(wait);
    track(wait.promise);
  };
  const settleModeSend = (error = null) => {
    const wait = awaitingSend.shift();
    if (wait) error ? wait.reject(error) : wait.resolve();
  };
  const sessions = {
    ...router,
    applyRouting: (...args) => track(router.applyRouting(...args)),
    applyMode: (...args) => router.applyMode(...args).then(stopped => {
      if (stopped === null) settleModeSend();
      return stopped;
    }, error => { settleModeSend(error); throw error; }),
    send: (...args) => {
      const result = router.send(...args);
      if (args[3] === 'system' && awaitingSend.length) {
        const wait = awaitingSend.shift();
        result.then(wait.resolve, wait.reject);
      }
      return result;
    },
  };
  const tellMode = (s, project, leaving = false) => {
    if (s.nativeStructured && s.nativeRuntimeSessionId && !leaving) expectModeSend();
    nativeHost.tellMode(s, project, leaving);
  };
  const tellRemoteRouting = (s, project, modeChanged) => {
    if (s.cliActive && s.nativeStructured && s.nativeRuntimeSessionId && modeChanged) expectModeSend();
    nativeHost.tellRemoteRouting(s, project, modeChanged);
  };
  const settle = async () => { while (inFlight.size) await Promise.all([...inFlight]); };
  return { sessions, tellMode, tellRemoteRouting, settle };
}

async function modeSwitchFixture(t, { agent, kind = 'local', initialConductor = false, resumeId = null, replayOnResume = false } = {}) {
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
  const deps = { sessions, nativeSpecs: specs, store, routing, rooms, roomHost, adapterOf, randomUUID, report: assert.fail,
    send() {}, broadcast() {}, scheduleState() {}, findProject: () => project, path,
    writeSeatMap: () => '', startupNote: () => '', READING_NOTE: '', handoffFile: () => '',
    updateDispatchLaunchSeats() {}, updateDispatchSeats() {}, updateBootstrapLead() {},
    activateNative(spec) { specs.set(spec.terminalId, spec); },
    structuredEvent(id, event) {
      if (event.type === 'turn.started' && event.payload.origin === 'user') store.expectCompletion(project.id);
      const spec = specs.get(id);
      if (!sessions.has(id) || sessions.get(id).nativeRuntimeSessionId !== event.runtimeSessionId) {
        const s = { terminalId: id, projectId: project.id, agent: spec.agent, sessionId: spec.sessionId, skillSessionId: spec.skillSessionId,
          nativeStructured: true, nativeSpec: spec, nativeRuntimeSessionId: event.runtimeSessionId, cliActive: true, status: 'codex',
          bootstrapFile, remoteConnection: remote };
        sessions.set(id, s);
      }
    },
    nativeSpec(id, selected, resume) {
      const sessionId = randomUUID();
      const spec = { agent: selected, owner: 'gui', kind, projectId: project.id, terminalId: id, cwd: project.path,
        sessionId, sessionKey: 'k', bootstrapFile, providerSessionId: resume ? resumeId : null };
      specs.set(id, spec);
      return spec;
    } };
  const nativeHost = createNativeHost(deps);
  const router = createRouter({ ...nativeHost.nativeRouterOptions(root, provider, provider, { agy: provider }), claude: provider, settings: { get: () => ({}) } });
  const delivery = trackModeDelivery(router, nativeHost);
  deps.nativeSessions = delivery.sessions;
  presentation = createSessionPresentation({
    adapterOf, sessions, store, routing, nativeSessions: delivery.sessions, report: assert.fail, refreshRemoteRouting,
    updateDispatchSeats, updateBootstrapMode, updateBootstrapLead: () => {}, send() {}, t: s => s,
    tellMode: delivery.tellMode, tellRemoteRouting: delivery.tellRemoteRouting,
  });
  const save = async (conductor, roles = { backend: { enabled: true } }) => {
    const digest = routing.seatsInfo(project.id).routing.digest ?? null;
    assert.deepEqual(routing.setRouting('project', project.id, { conductor, roles: { orchestrator: seatOf, ...roles } }, digest), { ok: true });
    await presentation.refreshRoutingNotes(new Set(), project.id);
    await delivery.settle();
  };
  assert.deepEqual(routing.setRouting('project', project.id, { conductor: initialConductor, roles: { orchestrator: seatOf } }, null), { ok: true });
  if (bootstrapFile) updateBootstrapMode(bootstrapFile, initialConductor);
  const opened = await router.start('pane', { agent, resume: !!resumeId });
  t.after(async () => { await router.close(); await rooms.flush(); routing.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return {
    router, save, state, sessions, remote, opened, routing, project,
    runtime: () => state.runtimes.at(-1),
    completionArmed: () => completionArmed,
    sendOwner: (text, id = randomUUID()) => router.send('pane', sessions.get('pane').nativeRuntimeSessionId, { clientMessageId: id, text }, 'owner'),
  };
}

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
      assert.match(note, /the owner changed this team's roles\. .*reviewer = 审查 \(read-only\): /);
      assert.match(note, /toOwner: true/, 'the first role brings the conductor rules');
      assert.match(note, /start_role/);
      assert.doesNotMatch(note, /do not call start_role/);
      await f.save(true, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } });
      await f.sendOwner('again');
      assert.equal(f.runtime().sent.at(-1).roomNote, undefined, 'the same team is not told twice');
    });
  }
}

test('a conductor started with its roles hears a role added later', async t => {
  const f = await modeSwitchFixture(t, { agent: 'codex', kind: 'local', initialConductor: true });
  // The launch the host freezes for the conversation (host-inputs.cjs): its roles are the team the lead was told.
  f.routing.launch(f.project, false, f.sessions.get('pane').sessionId, { agent: 'codex', started: true });
  await f.sendOwner('hello');
  assert.equal(f.runtime().sent.at(-1).roomNote, undefined);
  await f.save(true, { reviewer: { enabled: true, model: 'claude-haiku-5-5', effort: 'low' } });
  await f.sendOwner('next');
  assert.match(f.runtime().sent.at(-1).roomNote, /the owner changed this team's roles\. .*reviewer = /);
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
