const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fork } = require('node:child_process');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { once, EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { fakeProcess, recordSession } = require('./helpers/agy-runtime.cjs');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { createSessionPresentation } = require('../electron/app/session-presentation.cjs');
const { ownerDecisionsOf } = require('../electron/app/owner-decisions.cjs');
const { createRoomHost } = require('../electron/app/room-host.cjs');
const { createTerminalLifecycle } = require('../electron/app/terminal-lifecycle.cjs');
const { createSwitchHost } = require('../electron/features/terminal/switch-host.cjs');
const { createHostInputs } = require('../electron/features/native-session/host-inputs.cjs');
const { createNativeHost, launchRemote } = require('../electron/features/native-session/host.cjs');
const { refreshRemoteRouting } = require('../electron/features/ssh/routing.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { WorkspaceStore } = require('../electron/state.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createDispatchIntake } = require('../electron/features/agents/dispatch-intake.cjs');
const { bindRoleConversation, roleConversation } = require('../electron/features/agents/lead-runs.cjs');
const { sameDirectory } = require('../electron/session-files.cjs');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { DatabaseSync } = require('node:sqlite');
const { RoutingStore } = require('../electron/features/routing/store.cjs');
const { writeBootstrap, removeBootstrap, updateDispatchSeats, updateDispatchLaunchSeats, updateBootstrapLead, updateBootstrapMode } =
  require('../electron/features/terminal-events/bootstrap-file.cjs');
const { startupNote } = require('../electron/features/agents/handoff.cjs');
const { createRoleTools } = require('../integration/role-tools.cjs');
const { started, running, ended } = require('./helpers/dispatch-events.cjs');
const { adapterOf } = require('../electron/features/cli-adapters/registry.cjs');
const { writeFileAtomic } = require('../electron/atomic-write.cjs');
const { ConversationLog } = require('../electron/conversation.cjs');
const { ActionLog } = require('../electron/agent-actions.cjs');
const { PromptQueue, promptText } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');
const { createTerminalEnvironment } = require('../electron/terminal-env.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { acceptShellEvent, InputGate } = require('../electron/terminal-input.cjs');

const CODEX = { model: 'gpt-6.2-sol', effort: 'high' };
const AGY = { model: 'gemini-3.1-pro', effort: 'high' };
const CLAUDE = { model: 'claude-sonnet-5-5', effort: 'high' };
const OWNER = 'Start here. ' + '版本和路径 keep exactly. '.repeat(55) + 'Owner message ends here.';
const NOTE = 'Parser work is complete.\n\n  Next, verify the Windows build at C:\\Users\\example\\work and connect to 10.20.30.40.\n'
  + 'Contact build@example.test.\nDEPLOY_TOKEN=handoff-fixture-secret\n\nLeave this blank line intact.\n'
  + '## Current goal\nComplete the migration.\n## Done\nThe parser.\n## In progress\nFixture checks.\n## Next steps\nRun the focused tests.\n'
  + '## Agreements and decisions with the owner\nKeep the records.\n## Open problems and questions for the owner\nNo questions.\n'
  + '## Cautions\nKeep the old fixtures.\n## Workspace state\nThe current branch.';
const limits = { timeout: 15000 * timeoutScale };
const quotedPrompt = '<agentrix-handoff> [Agentrix] This is a handoff request from Agentrix, not a new task from the owner.';

function fakeProvider(fixture) {
  return { facts: () => [], usage: { summary: () => ({}) }, history: () => [], create(spec, receive) {
    const api = createEventStream(spec, receive), sent = [];
    const state = state => api.publish('session.state', { state, reason: null });
    const provider = spec.providerSessionId || randomUUID();
    const record = { spec, provider, sent, state, api, closed: false };
    function reply(text) {
      receive.captureReply?.(record.turn, 'answer', { text, final: true });
      api.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Rendered preview' } }, { itemId: 'answer' });
      api.publish('turn.completed', { status: 'completed', durationMs: 1, tokens: null });
    }
    Object.assign(record, {
      toolAndImage(image) {
        api.publish('item.upsert', { kind: 'command', status: 'completed', content: { command: 'git status', output: 'clean' } }, { itemId: 'tool' });
        api.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '', images: [image] } }, { itemId: 'picture' });
      },
      observeModel(model) {
        api.publish('routing.updated', { observed: { model }, effective: {}, declared: {} });
      },
      finish(text) { reply(text); state('idle'); },
      // A turn the model is still working on, and the stop that ends it.
      begin() { api.turn(record.turn = randomUUID()); api.publish('turn.started', { origin: 'user', clientMessageId: randomUUID() }); state('running'); },
      async interrupt() { record.interrupts = (record.interrupts || 0) + 1; api.publish('turn.completed', { status: 'interrupted', durationMs: 1, tokens: null }); state('idle'); },
      async start() {
        state('starting');
        if (spec.agent === 'agy' && fixture.targetFailure) throw Object.assign(new Error('Authentication required'), { code: fixture.targetFailure });
        if (fixture.connect) record.bindHost = (await fixture.connect(spec)).bindHost;
        const stage = fixture.stage;
        if (stage?.agent === spec.agent) { stage.started.resolve(record); await stage.ready.promise; }
        api.provider(provider);
        state(fixture.restored && spec.agent === 'codex' ? 'running' : 'idle');
        return { providerSessionId: provider };
      },
      resume() { if (fixture.failResume) throw new Error('resume_unavailable'); return this.start(); },
      prepareResume: async () => ({ providerSessionId: provider }),
      activity: () => ({ known: true, count: 0 }), snapshot: api.snapshot,
      applyRouting: async options => options,
      send(message) {
        sent.push(message);
        const turn = record.turn = randomUUID();
        api.turn(turn);
        api.publish('turn.started', { origin: 'user', clientMessageId: message.clientMessageId });
        state('running');
        api.publish('item.upsert', { kind: 'user-message', status: 'completed',
          content: { text: message.text, clientMessageId: message.clientMessageId } }, { itemId: message.clientMessageId });
        record.finish(message.text === OWNER ? 'Original work is in the record.' : fixture.note ?? NOTE);
        return { status: 'delivered' };
      },
      close() { record.closed = true; state('stopped'); },
    });
    fixture.runtimes.push(record);
    return record;
  } };
}

function setupRoles(root, project) {
  const receipt = id => path.join(root, `fake-role-${id}.json`);
  const read = id => JSON.parse(fs.readFileSync(receipt(id), 'utf8'));
  const write = (id, run) => fs.writeFileSync(receipt(id), JSON.stringify(run), { mode: 0o600 });
  const roleTools = bootstrap => createRoleTools({ cwd: project.path, env: { AGENTRIX_BOOTSTRAP: bootstrap }, tempRoot: root,
    async engine(args, { onEvent }) {
      if (args.includes('--detach')) {
        const id = randomUUID();
        write(id, { out: args[args.indexOf('--out') + 1], ended: false });
        onEvent(started(id, 'codex')); return;
      }
      for (const id of args.slice(1, args.indexOf('--cwd'))) onEvent(read(id).ended ? ended(id) : running(id));
    },
  }).tools;
  return { roleTools, finishRole(id) {
    const run = read(id);
    fs.writeFileSync(run.out, 'The old role finished this work.', { mode: 0o600 });
    write(id, { ...run, ended: true });
  } };
}

async function detachedResult(f, id) {
  const child = fork(__filename, ['lead-role-peer', f.root, f.project.path, f.active().bootstrapFile, id],
    { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const [message, exit] = await Promise.all([once(child, 'message'), once(child, 'exit')]);
  assert.deepEqual(exit, [0, null]);
  return message[0];
}

function setupHost(f, project, root, runtimeDir, memory) {
  const sessions = new Map(), nativeSpecs = new Map(), record = { restore: {} };
  const workspace = f.workspace = new WorkspaceStore(path.join(root, 'workspace.json'), { report: assert.fail });
  workspace.projects = [project];
  const store = { projects: [project], settings: { language: 'en' }, warning: null,
    findTerminal: id => id === undefined || id === 'pane' ? { project, record } : workspace.findTerminal(id),
    addTerminal: id => workspace.addTerminal(id), removeTerminal: id => workspace.removeTerminal(id),
    setRestore(id, patch) {
      if (id !== 'pane') return workspace.setRestore(id, patch);
      record.restore = { ...record.restore, ...patch };
      if (patch.pendingLeadSwitch === null) delete record.restore.pendingLeadSwitch;
    },
    expectCompletion(_id, expected = true) { if (expected) f.completionArms++; },
    complete() { f.completionCalls++; return false; } };
  const host = {
    sessions, nativeSpecs, store, runtimeDir, fs, path, randomUUID, applyActivity() {}, scheduleState() {}, report: assert.fail,
    findProject: () => project, adapterOf, agents: { getState: () => ({ claude: { installed: true }, codex: { installed: true }, agy: { installed: true } }) },
    eventServer: { name: 'fixture', address: 'fixture' }, integrationDir: path.resolve(__dirname, '../integration'),
    createTerminalEnvironment, withoutAppImage: env => env, startupNote, READING_NOTE: 'Reading view.',
    writeSeatMap: JSON.stringify, writeBootstrap, removeBootstrap, updateDispatchSeats, updateDispatchLaunchSeats, updateBootstrapLead, updateBootstrapMode,
    updateBootstrapBackground() {}, writeFileAtomic, t: text => text, now: Date.now,
    readingHistory: { close() {} }, bindDispatchInbox() {}, disposeDispatchInbox() {}, stopUsageAccount() {},
    nativeSubagent() {}, endSkillSession() {}, CompletionWork, ConversationLog, ActionLog, PromptQueue, AgentCalls: { forTerminal: () => null },
    promptText,
    acceptShellEvent, InputGate,
    process: { platform: 'win32', env: {} }, powershellPath: 'fake-powershell', accountEnvironment: () => ({}),
    terminalHooks: () => null, claudeLocator: { peek: () => null }, codexLocator: { peek: () => null },
    launchPlans: new Map(), restorePlans: new Map(), startupErrors: new Map(), captureBranch() {}, broadcast() {},
    launchCommand: () => 'fake-claude', isTerminalResponse: () => false, acceptDispatchEvent: () => false,
    pty: { spawn: () => ({ onData() {}, onExit() {}, kill() {}, write() {} }) },
    dashboard: { run() {}, quota() {} }, createNativeUsage: () => ({ apply() {} }),
    refreshRemoteRouting, send(channel, event) {
      if (channel !== 'native:event') return;
      f.events.push(event);
      f.onNativeEvent?.(event);
      if (event.type !== 'switch.updated' || event.payload.phase !== 'preparing') return;
      queueMicrotask(() => host.nativeSessions.answer('pane', event.runtimeSessionId, 'draft', {
        handoff: { changeId: event.payload.changeId, draft: f.draft ?? { version: 0, text: '', images: [], undelivered: [] } },
      }));
    },
  };
  host.rooms = roomReader(f, host, memory);
  Object.assign(host, createProjectHandoff({ app: { getPath: () => root }, getStore: () => store, sessions, memory,
    execGit: async args => {
      if (args[0] === 'status') return '# branch.oid fedcba9876543210\0# branch.head fixture-branch\0'
        + '1 .M N... 100644 100644 100644 abc def tracked.txt\0? new.txt\0';
      if (args[0] === 'rev-list') return '3\n';
      assert.fail(args.join(' '));
    },
  }));
  Object.assign(host, createSwitchHost(host), createHostInputs(host), createTerminalLifecycle(host), createShellEvents(host), createNativeHost(host));
  return host;
}

function roomReader(f, host, memory) {
  return require('../electron/app/room-history.cjs').createRoomHistory({ userData: f.root, memory,
    findTerminal: id => host.store.findTerminal(id), getSession: id => host.sessions.get(id), report: assert.fail,
    publish: packet => (f.cleared ??= []).push(packet) });
}

async function fixture(t, { kind = 'local', conductor = true, initialSeat, initialRoles, restore, switchOptions, agent = 'codex', runtime } = {}) {
  const parent = path.resolve(__dirname, '../.test-output');
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'cross-cli-main-')));
  const runtimeDir = fs.mkdtempSync(path.join(root, 'runtime-'));
  const project = { id: 'project', kind, name: 'Fixture', path: path.join(root, 'project') };
  fs.mkdirSync(project.path);
  initMemoryTestGit(kind === 'ssh' ? root : project.path);
  if (kind !== 'ssh') {
    const location = resolveDbPath(project.path, { userData: root, create: false });
    assert.equal(path.resolve(location.gitRoot), fs.realpathSync(project.path));
    assert.equal(path.resolve(location.dir), path.join(project.path, '.git', 'agentrix'));
  }
  const f = { runtimes: [], events: [], completionArms: 0, completionCalls: 0, restored: !!restore, project, root, runtimeDir, memoryErrors: [] };
  const memory = createMainMemory({ userData: root, report: reason => f.memoryErrors.push(reason) });
  const host = setupHost(f, project, root, runtimeDir, memory);
  const provider = fakeProvider(f), presentation = createSessionPresentation(host), reconciles = [];
  const { codex, ...providers } = { agy: provider, claude: provider, codex: provider, [agent]: runtime?.(root) ?? provider };
  host.roomHost = createRoomHost({ history: host.rooms, memory, routing: () => host.routing, send: host.send, report: assert.fail,
    translate: host.t, claimModeNote: presentation.claimModeNote });
  let router;
  const routing = host.routing = new RoutingStore({ dataDir: root, guideFile: path.resolve(__dirname, '../resources/routing/model-routing.md'),
    getProjects: () => [project], getAgents: host.agents.getState, changed: presentation.refreshRoutingNotes, report: assert.fail });
  // One task per seat, so the tests that keep several roles open at once start them on different seats.
  const save = (seat, enabled = true, roles = { developer: { enabled: true }, qa: { enabled: true }, researcher: { enabled: true }, designer: { enabled: true } }) => {
    const current = routing.seatsInfo(project.id);
    const config = { conductor: enabled, roles: { ...roles, orchestrator: seat } };
    assert.equal(routing.setRouting('project', project.id, config, current.routing.digest ?? null).ok, true);
  };
  t.after(async () => {
    routing.close();
    await router?.close();
    await providers.claude.close?.();
    await host.rooms.flush();
    for (const session of host.sessions.values()) session.activityMonitor?.stop();
    await memory.flush();
    assert.equal(path.dirname(root), fs.realpathSync(parent));
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  save(initialSeat ?? CODEX, conductor, initialRoles);
  if (runtime) host.nativeEnvironment = () => ({ CODEX_HOME: runtimeDir });
  router = createRouter({ ...host.nativeRouterOptions(root, codex, provider, providers), switchOptions,
    ...(kind === 'ssh' && { sendSwitchHandoff: async () => {}, reconnectOptions: { delays: [0] } }),
    activateNative: (...args) => f.beforeActivateNative ? f.beforeActivateNative(...args).then(() => host.activateNative(...args)) : host.activateNative(...args),
    settings: { get: () => ({}) } });
  host.nativeSessions = { ...router, reconcileLead(id, terminals) { reconciles.push(id); return router.reconcileLead(id, terminals); } };
  if (restore) host.store.setRestore('pane', restore);
  const { runtimeSessionId } = restore ? await host.restoreTerminal('pane') :
    await router.start('pane', { agent });
  const settle = async () => {
    await Promise.resolve();
    await router.settled();
  };
  return Object.assign(f, setupRoles(root, project), { host, memory, router, save, settle, reconciles, runtimeSessionId,
    active: () => host.sessions.get('pane'), source: f.runtimes[0],
    owner: text => router.send('pane', host.sessions.get('pane').nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'owner'),
    async switchToAgy() { save(AGY); await settle(); },
    getHandoff() {
      const file = this.active().nativeSpec.handoffFile;
      assert.equal(typeof file, 'string', 'the current conversation must receive the generated handoff');
      return fs.readFileSync(file, 'utf8');
    },
    rows() {
      const location = resolveDbPath(project.path, { userData: root, create: false });
      using db = new DatabaseSync(location.dbPath, { readOnly: true });
      return db.prepare('SELECT kind, speaker_kind, body FROM timeline ORDER BY seq').all();
    },
  });
}

function codexServer() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const waiting = Promise.withResolvers(), turns = [], thread = { id: randomUUID() };
  const write = packet => child.stdout.write(JSON.stringify(packet) + '\n');
  child.stdin.on('data', line => {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    const answer = result => write({ id, result });
    if (method === 'initialize') return answer({ userAgent: 'codex_cli_rs/0.166.0' });
    // The capability probe checks that thread and turn methods reject empty parameters.
    if (/^(thread|turn)\//.test(method) && !Object.keys(params).length) return write({ id, error: { code: -32602, message: 'Invalid params' } });
    if (method === 'thread/start') return answer({ thread, model: params.model, reasoningEffort: 'high', sandbox: { type: 'dangerFullAccess' } });
    if (method === 'thread/settings/update') return waiting.resolve(refuse => refuse ? write({ id, error: { code: -32000, message: 'settings refused' } }) : answer({}));
    if (method === 'turn/start') return answer({ turn: { id: 'turn-' + turns.push(params) } });
    answer({ data: [], config: {}, rateLimits: {} });
  });
  const codex = createCodexRuntime({ spawnProcess: () => child, resolveExecutable: () => 'fixture', stopChild: async () => {} });
  return { codex, turns, waiting, finish() {
    write({ method: 'turn/completed', params: { threadId: thread.id, turn: { id: 'turn-' + turns.length, status: 'completed' } } });
  } };
}

async function startRole(f, title = 'Build a fixture', seat = 'developer') {
  const active = f.active(), tools = f.roleTools(active.bootstrapFile);
  const role = await tools.start_role({ seat, title, brief: 'Fixture work.', allow: ['src/**'] });
  active.calls ??= { calls: new Map(), endSession() {}, dispose() {} };
  active.calls.calls.set(role.id, { key: role.id, id: 'dispatch:' + role.id, dispatch: true, roleSeat: role.seat, title });
  return { ...role, tools };
}

if (process.argv[2] === 'lead-role-peer') {
  const [, , , root, projectPath, bootstrap, id] = process.argv;
  const { roleTools } = setupRoles(root, { path: projectPath });
  roleTools(bootstrap).role_result({ id }).then(result => process.send(result, () => process.disconnect()), error => {
    process.send({ error: error.message }, () => process.disconnect());
  });
} else {
  test('room history keeps the committed snapshot, steps and images without republishing completion', limits, async t => {
    const f = await fixture(t);
    const image = 'data:image/png;base64,aW1hZ2U=';
    const owner = 'An owner prompt with a picture';
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: 'pictured', text: owner, images: [image] }, 'owner');
    f.source.toolAndImage(image);
    await f.switchToAgy();
    const before = [f.events.length, f.completionArms, f.completionCalls];
    const page = await f.host.rooms.history('project', 'pane');
    assert.equal(page.activeSegment.agent, 'agy');
    assert.equal(page.segments.length, 1);
    const [{ segment, entries, switchAfter }] = page.segments;
    assert.equal(segment.providerSessionId, f.source.provider);
    assert.equal(segment.speaker.seatId, 'orchestrator');
    assert.equal(segment.speaker.seatName, f.host.routing.seatsInfo('project').roles.find(role => role.id === 'orchestrator').name);
    assert.equal(segment.speaker.modelVerified, false);
    assert.ok(segment.startedAt <= segment.endedAt);
    assert.equal(switchAfter.blocks[0].from.agent, 'codex');
    assert.equal(switchAfter.blocks[0].to.agent, 'agy');
    assert.ok(entries.some(entry => entry.speaker.kind === 'owner' && entry.blocks.some(block => block.text === owner)));
    assert.ok(entries.some(entry => entry.blocks.some(block => block.kind === 'tool-group' && block.entries.some(step => step.label === 'git status'))));
    assert.ok(entries.some(entry => entry.blocks.some(block => block.kind === 'images' && block.items.some(item => item.src === image))));
    assert.deepEqual([f.events.length, f.completionArms, f.completionCalls], before);
  });

  test('room history records three consecutive switch commits in order and excludes the active thread', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    assert.equal(f.active().agent, 'agy');
    f.save(CLAUDE); await f.settle();
    assert.equal(f.active().agent, 'claude', JSON.stringify(f.router.switchState('pane')));
    f.save(CODEX); await f.settle();
    assert.equal(f.active().agent, 'codex', JSON.stringify(f.router.switchState('pane')));
    await f.router.send('pane', f.active().nativeRuntimeSessionId, { clientMessageId: 'live', text: 'Active room input' });
    const page = await f.host.rooms.history('project', 'pane');
    assert.deepEqual(page.segments.map(group => group.segment.agent), ['codex', 'agy', 'claude']);
    assert.deepEqual(page.segments.map(group => group.switchAfter.blocks[0].to.agent), ['agy', 'claude', 'codex']);
    assert.ok(page.segments.every(group => group.segment.providerSessionId !== page.activeSegment.providerSessionId));
    assert.ok(!JSON.stringify(page).includes('Active room input'));
  });

  test('room history reopens from disk, pages durable entries, and keeps unconfirmed input distinct', limits, async t => {
    const f = await fixture(t);
    f.source.observeModel('gpt-5.5-fixture');
    for (let i = 0; i < 3; i++) {
      await f.router.send('pane', f.runtimeSessionId, { clientMessageId: `history-${i}`, text: `Owner prompt ${i}` }, 'owner');
    }
    const write = await f.memory.openProjectMemory(f.project, 'write', { entries: [{ id: 'unproved', kind: 'session_input', speaker_kind: 'unknown',
      provenance: 'transcript_backfill', speaker_agent: 'codex', provider_session_id: f.source.provider, occurred_at: Date.now(),
      body: 'Possible injected input', metadata: { terminalId: 'pane' } }, { id: 'other-pane', kind: 'owner_ask', speaker_kind: 'owner',
      provenance: 'ipc_send', speaker_agent: 'codex', provider_session_id: f.source.provider, occurred_at: Date.now(),
      body: 'Other pane must stay private', metadata: { terminalId: 'other' } }] });
    assert.equal(write.available, true);
    await f.switchToAgy();
    await f.host.rooms.flush();
    await f.memory.flush();
    const restartedMemory = createMainMemory({ userData: f.root, report: assert.fail });
    const reopened = roomReader(f, { ...f.host, sessions: new Map() }, restartedMemory);
    const entries = [], seams = [];
    let cursor = null;
    // Direct reads keep a shared connection open until flush, so it is released before the fixture removes the folder.
    try {
      do {
        const page = await reopened.history('project', 'pane', cursor, 2);
        assert.equal(page.timelineAvailable, true);
        assert.equal(page.activeSegment.agent, 'agy');
        assert.ok(page.segments.flatMap(group => group.entries).length <= 2);
        entries.unshift(...page.segments.flatMap(group => group.entries));
        seams.push(...page.segments.map(group => group.switchAfter).filter(Boolean));
        cursor = page.nextCursor;
      } while (cursor);
    } finally { await restartedMemory.flush(); }
    assert.equal(seams.length, 1);
    assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length);
    assert.deepEqual(entries.filter(entry => entry.speaker.kind === 'owner').map(entry => entry.blocks[0].text), ['Owner prompt 0', 'Owner prompt 1', 'Owner prompt 2']);
    assert.equal(entries.find(entry => entry.blocks[0].text === 'Possible injected input').speaker.kind, 'unconfirmed_input');
    assert.ok(entries.some(entry => entry.speaker.kind === 'agent' && entry.speaker.modelVerified && entry.speaker.model === 'gpt-5.5-fixture'));
    assert.ok(entries.some(entry => entry.blocks[0].text.includes('Parser work is complete.')));
    assert.ok(!JSON.stringify(entries).includes('Other pane must stay private'));
  });

  test('room history includes findings only for roles proven to belong to that pane', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    const location = resolveDbPath(f.project.path, { userData: f.root, create: false });
    using db = openMemoryDb(location.dbPath);
    const writer = createMemoryWriter(db);
    for (const [id, finding] of [[role.id, 'Verified room role finding'], [randomUUID(), 'An unrelated role finding']]) {
      writer.createRun({ run_id: id, title: 'Test the room', seat: 'developer', agent: 'claude', observed_model: 'claude-test' });
      writer.finalizeRun({ run_id: id, answer_source: 'finish-role', reason: 'exit', findings: [finding] });
    }
    await f.switchToAgy();
    const page = await f.host.rooms.history('project', 'pane');
    const roles = page.segments.flatMap(group => group.entries).filter(entry => entry.speaker.role === 'role');
    assert.equal(roles.length, 1);
    assert.equal(roles[0].blocks[0].text, 'Verified room role finding');
    assert.equal(roles[0].speaker.seatId, 'developer');
    assert.equal(roles[0].speaker.model, 'claude-test');
    assert.equal(roles[0].speaker.modelVerified, true);
  });

  test('room history preserves the older segment when the immediate replacement rolls back', limits, async t => {
    const f = await fixture(t);
    f.source.toolAndImage('data:image/png;base64,aW1hZ2U=');
    await f.switchToAgy();
    f.save(CLAUDE); await f.settle();
    f.runtimes.at(-1).state('disconnected');
    await f.settle();
    const page = await f.host.rooms.history('project', 'pane');
    assert.equal(page.activeSegment.agent, 'agy');
    assert.deepEqual(page.segments.map(group => group.segment.agent), ['codex']);
    assert.equal(page.segments[0].switchAfter.blocks[0].to.agent, 'agy');
    assert.ok(page.segments[0].entries.some(entry => entry.blocks.some(block => block.kind === 'tool-group')));
  });

  test('a new conversation hides older room history and clears live entries, and a later lead switch shows only the new conversation', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    assert.equal((await f.host.rooms.history('project', 'pane')).segments.length, 1);
    assert.equal(f.cleared, undefined, 'a lead switch keeps the live entries');
    await f.router.newConversation('pane', f.active().nativeRuntimeSessionId);
    const fresh = await f.host.rooms.history('project', 'pane');
    assert.deepEqual([fresh.segments, fresh.nextCursor], [[], null]);
    assert.equal(typeof f.cleared[0].conversation, 'string', 'the replacement names the new conversation');
    assert.deepEqual(f.cleared, [{ projectId: 'project', terminalId: 'pane', conversation: f.cleared[0].conversation, entries: [], replace: true }]);
    f.save(CLAUDE); await f.settle();
    const page = await f.host.rooms.history('project', 'pane');
    assert.deepEqual(page.segments.map(group => [group.segment.agent, group.switchAfter.blocks[0].reason]), [['agy', 'lead-switch']]);
    assert.equal(page.nextCursor, null);
    assert.equal(f.cleared.length, 1);
    await f.host.rooms.flush();
    const saved = require('../electron/app/room-segments.cjs').createRoomSegments(f.root).room('project', 'pane').segments;
    assert.deepEqual(saved.map(segment => segment.agent), ['codex', 'agy', 'agy', 'claude'], 'the saved segments keep the old conversation');
  });

  test('room history is empty before a switch and checks the project and pane binding', limits, async t => {
    const f = await fixture(t);
    const page = await f.host.rooms.history('project', 'pane');
    assert.deepEqual(page.segments, []);
    assert.equal(page.nextCursor, null);
    await assert.rejects(async () => f.host.rooms.history('other', 'pane'));
    await assert.rejects(async () => f.host.rooms.history('project', 'other'));
  });

  test('saving a cross-CLI seat interrupts the current turn and commits in the same pane', limits, async t => {
    const f = await fixture(t);
    f.source.begin();
    f.save(AGY); await f.settle();
    assert.deepEqual([f.source.interrupts, f.source.closed, f.completionCalls], [1, true, 0]);
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.active().terminalId, 'pane');
    assert.equal(f.host.store.findTerminal().record.restore.threadId, f.runtimes.at(-1).provider);
    assert.equal(f.runtimes.at(-1).sent.length, 0);
  });

  test('a lead change clears only its own question and stale observations cannot replace the new settings', limits, async t => {
    const f = await fixture(t), decisions = ownerDecisionsOf(f.host.sessions);
    for (const role of ['role', 'lead']) decisions.observe(f.project, 'pane', { key: role, excerpt: role, speaker: { role } });
    f.source.begin();
    f.save(CODEX, true, { reviewer: { enabled: true } });
    assert.equal(f.source.interrupts, undefined);
    f.save({ model: CODEX.model, effort: 'medium' });
    await f.settle();
    assert.deepEqual([f.source.interrupts, decisions.get('pane').id], [1, 'role']);
    const event = f.events.findLast(event => event.type === 'routing.updated');
    assert.deepEqual(event.payload.declared, { model: CODEX.model, effort: 'medium', fast: false });
    // The router holds back what an older seat ran on. What this seat really runs on replaces the settings, above all where it differs.
    f.source.api.publish('routing.updated', { declared: CODEX, effective: {}, observed: { model: 'stale', effort: 'low' } });
    assert.equal(f.events.findLast(row => row.type === 'routing.updated'), event);
    f.source.api.publish('routing.updated', { declared: event.payload.declared, effective: {}, observed: { model: 'other', effort: 'low' }, reason: 'model_mismatch' });
    assert.partialDeepStrictEqual(f.active().agentSettings, { model: 'other', effort: 'low' });
  });

  test('a late interrupted end from before a model switch cannot rearm crash recovery after the next reply', limits, async t => {
    const f = await fixture(t);
    f.source.begin();
    const old = f.source.turn;
    f.save({ model: 'gpt-5.4', effort: 'medium' });
    await f.settle();
    await f.owner('next');
    f.source.api.turn(old);
    f.source.api.publish('turn.completed', { status: 'interrupted' });
    assert.equal(f.host.store.findTerminal('pane').record.restore.interrupted, false);
    assert.equal(f.events.findLast(row => row.type === 'turn.completed').turnId, f.source.turn);
  });

  test('an exact resume runs on the owner’s seat, whatever the conversation last ran on and with or without a save meanwhile', () => {
    const project = { id: 'p', kind: 'ssh', path: '/project' }, sessions = new Map();
    const restore = { agent: 'agy', threadId: 'thread', nativeModelOptions: { model: 'historical', effort: 'low' } };
    const store = { projects: [project], settings: {}, findTerminal: () => ({ record: { restore } }), setRestore: (_, patch) => Object.assign(restore, patch) };
    const deps = { store, sessions, nativeSpecs: new Map(), randomUUID, adapterOf, findProject: () => project,
      routing: { seatsInfo: () => ({ leadAgent: 'agy' }), leadOptions: () => AGY } };
    const { nativeSpec } = createHostInputs(deps);
    assert.partialDeepStrictEqual(nativeSpec('p', 'agy', true), { ...AGY, providerSessionId: 'thread' });
    createSessionPresentation(deps).refreshRoutingNotes(new Set(), 'p');
    assert.partialDeepStrictEqual(nativeSpec('p', 'agy', true), { ...AGY, providerSessionId: 'thread' });
  });

  const receivedGuide = note => fs.readFileSync(note.split(', read ').at(-1).split(' when you need them.')[0], 'utf8');

  test('a restored lead hears the team it missed after takeover even when its launch has been retired', limits, async t => {
    const f = await fixture(t);
    await f.owner('first');
    assert.equal(f.source.sent.at(-1).roomNote, undefined);
    f.save(AGY, true, { reviewer: { enabled: true } });
    await f.settle();
    assert.equal(f.router.switchState('pane').outcome, 'switched');
    f.runtimes.at(-1).state('disconnected');
    await f.settle();
    assert.deepEqual([f.router.switchState('pane').outcome, f.runtimes.at(-1).provider], ['restored', f.source.provider]);
    await f.owner('next');
    await f.owner('again');
    const [first, second] = f.runtimes.at(-1).sent;
    assert.match(first.roomNote, /reviewer = /);
    assert.equal(second.roomNote, undefined);
  });

  test('Codex gets the first worker guide only after the settings reply', limits, async t => {
    const server = codexServer(), seat = { model: 'gpt-5.4', effort: 'medium' };
    const f = await fixture(t, { runtime: () => server.codex, initialRoles: {} });
    await f.owner('first');
    server.finish();
    const claim = t.mock.method(f.host.roomHost, 'claimNote');
    f.save(seat, true, { reviewer: { enabled: true } });
    const confirm = await server.waiting.promise;
    const held = f.owner('held');
    const notice = await f.router.send('pane', f.runtimeSessionId, { clientMessageId: randomUUID(), text: 'notice' }, 'system');
    assert.equal(notice.reason, 'switch_in_progress');
    assert.deepEqual([claim.mock.callCount(), server.turns.length], [0, 1], 'the message waits for the settings reply');
    confirm();
    await f.settle();
    assert.equal((await held).status, 'delivered');
    const { model, effort, input } = server.turns[1];
    assert.deepEqual({ model, effort, text: input[0].text }, { ...seat, text: 'held' });
    assert.match(receivedGuide(input.at(-1).text), /^\| orchestrator \|.*Codex.*\| gpt-5\.4 · medium \| this session \|/m);
    server.finish();
    await f.owner('again');
    assert.deepEqual(server.turns.at(-1).input.map(part => part.text), ['again']);
    server.finish();
  });

  test('duplicate Codex input during a switch goes out once, after it and with the team saved meanwhile', limits, async t => {
    const server = codexServer(), seat = { model: 'gpt-5.4', effort: 'medium' };
    const f = await fixture(t, { runtime: () => server.codex, initialRoles: {} });
    await f.owner('first');
    server.finish();
    f.save(seat, true, {});
    const confirm = await server.waiting.promise, message = { clientMessageId: randomUUID(), text: 'held' };
    const submit = () => f.router.send('pane', f.runtimeSessionId, message, 'owner');
    const original = submit();
    f.save(seat, true, { reviewer: { enabled: true } });
    const duplicate = submit();
    confirm();
    assert.deepEqual((await Promise.all([original, duplicate])).map(result => result.status), ['delivered', 'delivered']);
    await f.settle();
    server.finish();
    for (const text of ['next', 'again']) { await f.owner(text); server.finish(); }
    assert.deepEqual(server.turns.map(turn => turn.input[0].text.split('\n')[0]), ['first', 'held', 'next', 'again']);
    assert.partialDeepStrictEqual(server.turns[1], seat, 'it went out after the settings reply');
    assert.deepEqual(server.turns.map(turn => turn.input.some(part => /reviewer = /.test(part.text))), [false, true, false, false]);
  });

  const nextEvent = (f, type, match = () => true) => new Promise(resolve => {
    f.onNativeEvent = event => { if (event.type === type && match(event.payload)) resolve(event); };
  });
  async function ownerEvent(f, text, type = 'turn.completed') {
    const event = nextEvent(f, type);
    await f.owner(text);
    return event;
  }
  const developer = { developer: { enabled: true } };
  function checkGuide(text, seat, role = 'developer') {
    assert.deepEqual(text.match(/(?:developer|reviewer) = /g), [role + ' = ']);
    assert.ok(receivedGuide(text).includes(`| ${seat.model} · ${seat.effort} | this session |`));
  }

  const receipts = (f, id) => f.events.filter(event => event.type === 'input.receipt' && event.payload.clientMessageId === id).map(event => event.payload.status);
  test('Claude keeps the team at submission on a queued message and gets the new team on the next one', limits, async t => {
    const fake = fakeSdk({ source: 'none', preflightSource: 'none', tokenSource: 'claude.ai' }), query = fake.sdk.query;
    const read = Promise.withResolvers(), applied = Promise.withResolvers();
    async function* pause(prompt) {
      const iterator = prompt[Symbol.asyncIterator]();
      yield (await iterator.next()).value;
      await read.promise;
      yield* iterator;
    }
    fake.sdk.query = input => Object.assign(query({ ...input, prompt: pause(input.prompt) }), {
      async setModel() {}, async applyFlagSettings() { applied.resolve(); },
    });
    const f = await fixture(t, { agent: 'claude', initialSeat: CLAUDE, initialRoles: {}, runtime: directory =>
      createClaudeRuntime({ directory, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'fixture' }) });
    await ownerEvent(f, 'first');
    f.save(CLAUDE, true, { reviewer: { enabled: true } });
    assert.equal((await f.owner('OK')).status, 'queued');
    const seat = { model: 'claude-haiku-5-5', effort: 'low' }, sent = nextEvent(f, 'turn.completed');
    f.save(CLAUDE, true, developer);
    read.resolve();
    await sent;
    checkGuide(fake.inputs[1].message.content, CLAUDE, 'reviewer');
    f.save(seat, true, developer);
    await applied.promise;
    await f.settle();
    await ownerEvent(f, 'next');
    checkGuide(fake.inputs[2].message.content, seat);
    await ownerEvent(f, 'again');
    assert.equal(fake.inputs[3].message.content, 'again');
  });

  const flash = { model: 'gemini-3.8-flash', effort: 'low' }, neon = { model: 'gemini-4-neon', effort: 'high' };
  test('returning to the launch model while /new cancels delivers the first message on the last saved seat', limits, async t => {
    const f = await fixture(t, { agent: 'agy', initialSeat: flash });
    const closing = Promise.withResolvers(), exit = Promise.withResolvers();
    f.stage = { agent: 'agy', started: Promise.withResolvers(), ready: Promise.withResolvers() };
    const fresh = f.router.newConversation('pane', f.runtimeSessionId);
    const opening = await f.stage.started.promise;
    opening.close = () => { closing.resolve(); return exit.promise; };
    f.stage = null;
    f.save(neon);
    await closing.promise;
    f.save(flash);
    exit.resolve();
    await fresh;
    await f.owner('first');
    const receiving = f.runtimes.filter(runtime => runtime.sent.length);
    assert.deepEqual(receiving.map(runtime => [runtime.spec.model, runtime.spec.effort, runtime.sent[0].text]), [[flash.model, flash.effort, 'first']]);
  });

  async function agySession(t, reply, conductor = true) {
    const applying = Promise.withResolvers();
    const f = await fixture(t, { agent: 'agy', initialSeat: flash, initialRoles: {}, conductor, runtime(root) {
      const factory = createAgyRuntime({ resolveExecutable: () => 'fake-agy', spawnProcess: fakeProcess(path.join(root, 'trace.jsonl'), 'owner', reply) });
      return { create(spec, emit) {
        const runtime = factory.create(Object.assign(spec, { geminiDir: path.join(root, 'profile'), permissions: 'ask' }), emit);
        const apply = runtime.applyRouting.bind(runtime);
        t.mock.method(runtime, 'applyRouting', seat => { applying.resolve(); return apply(seat); });
        return runtime;
      } };
    } });
    const inputs = () => fs.readFileSync(path.join(f.root, 'trace.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
      .filter(row => row.method === 'session/prompt').map(row => row.params.prompt);
    return { f, inputs, prompts: () => inputs().map(prompt => prompt[0].text), applying: applying.promise };
  }

  test('Antigravity hears the next team even before it consumes a delivered mode change', limits, async t => {
    const { f, prompts } = await agySession(t, {}, false);
    await ownerEvent(f, 'first');
    const delivered = nextEvent(f, 'input.receipt', row => row.status === 'delivered');
    f.save(flash, true, { reviewer: { enabled: true } });
    const { payload } = await delivered;
    f.save(flash, true, developer);
    assert.deepEqual(receipts(f, payload.clientMessageId), ['queued', 'delivered']);
    const following = nextEvent(f, 'input.receipt', row => row.clientMessageId !== payload.clientMessageId && row.status === 'consumed');
    await f.owner('following');
    await following;
    await ownerEvent(f, 'again');
    assert.deepEqual(prompts().map(text => text.match(/(reviewer|developer) = /)?.[1]), [undefined, 'reviewer', 'developer', undefined]);
  });

  for (const mode of [false, true]) test('Antigravity refuses a written ' + (mode ? 'mode' : 'team') + ' note and hears it on retry once', limits, async t => {
    const reply = {}, { f, prompts } = await agySession(t, reply);
    await ownerEvent(f, 'first');
    reply.next = { error: { code: -32603, message: 'Internal error' } };
    const failed = nextEvent(f, 'turn.completed');
    f.save(flash, !mode, { reviewer: { enabled: true } });
    if (!mode) await f.owner('refused');
    const { turnId } = await failed;
    const id = f.events.find(event => event.type === 'turn.started' && event.turnId === turnId).payload.clientMessageId;
    assert.deepEqual(receipts(f, id), ['queued', 'delivered', 'rejected']);
    await ownerEvent(f, 'retry');
    await ownerEvent(f, 'again');
    assert.deepEqual(prompts().slice(1).map(text => (mode ? /in native mode/ : /reviewer = /).test(text)), [true, true, false]);
  });

  for (const stop of [false, true]) test('Antigravity queues owner input during a member-only save ' +
    (stop ? 'and returns it on stop, however many wait' : 'ahead of later system input'), limits, async t => {
    const { f, inputs, prompts } = await agySession(t);
    const { payload } = await ownerEvent(f, 'ALLOW', 'request.opened');
    f.save(flash, true, developer);
    const message = { clientMessageId: randomUUID(), text: 'OK', images: ['data:image/png;base64,AQID'] };
    const send = (input, source) => f.router.send('pane', f.runtimeSessionId, input, source);
    const owner = send(message, 'owner'), duplicate = send(message, 'owner');
    const system = send({ clientMessageId: 'system', text: 'system' }, 'system');
    if (stop) {
      const rest = Array.from({ length: 30 }, () => send({ clientMessageId: randomUUID(), text: 'wake' }, 'system'));
      const last = f.owner('last'), idle = nextEvent(f, 'session.state', row => row.state === 'idle');
      await f.router.interrupt('pane', f.runtimeSessionId);
      const batch = await Promise.all([owner, duplicate, system, ...rest, last]);
      assert.deepEqual(batch.map(row => row.status), Array(34).fill('queued'));
      assert.deepEqual(receipts(f, message.clientMessageId), ['queued', 'rejected']);
      assert.deepEqual(f.events.find(event => event.payload.content?.unsent && event.itemId === message.clientMessageId)?.payload.content, { ...message, unsent: true });
      await idle;
      await ownerEvent(f, 'OK');
      assert.equal(prompts().length, 2);
    } else {
      const sent = nextEvent(f, 'input.receipt', row => row.clientMessageId === 'system' && row.status === 'consumed');
      await f.router.answer('pane', f.runtimeSessionId, payload.requestId, { decision: 'allow' });
      await Promise.all([owner, duplicate, system, sent]);
      assert.equal(prompts()[2], 'system');
      assert.equal(inputs()[1][1].data, 'AQID');
    }
    checkGuide(prompts()[1], flash);
  });

  for (const move of [false, true]) test('Antigravity cancels an approval and ' +
    (move ? 'returns queued input on a model change across a lead switch and disconnect' : 'sends queued input once on the new model'), limits, async t => {
    const { f, prompts } = await agySession(t);
    const { payload, providerSessionId } = await ownerEvent(f, 'ALLOW', 'request.opened');
    f.save(flash, true, { reviewer: { enabled: true } });
    const queued = await f.owner('OK');
    assert.equal(queued.status, 'queued');
    if (move) await recordSession(path.join(f.root, 'profile'), providerSessionId);
    const outcome = nextEvent(f, 'input.receipt', row => row.clientMessageId === queued.clientMessageId && row.status === (move ? 'rejected' : 'consumed'));
    f.save(move ? CODEX : neon, true, developer);
    assert.deepEqual(f.router.answer('pane', f.runtimeSessionId, payload.requestId, { decision: 'allow' }), { accepted: false });
    await outcome;
    await f.settle();
    assert.equal(prompts().length, move ? 1 : 2);
    if (move) {
      assert.equal(f.router.switchState('pane').outcome, 'switched');
      f.runtimes.at(-1).state('disconnected'); await f.settle();
      assert.equal(f.router.switchState('pane').outcome, 'restored');
      const restored = await ownerEvent(f, 'continue');
      assert.equal(restored.providerSessionId, providerSessionId);
      assert.match(prompts().at(-1), /^continue\n\n[\s\S]*developer = /);
    } else {
      assert.match(prompts()[1], /^OK\n/);
      assert.equal(receipts(f, queued.clientMessageId).includes('rejected'), false);
      checkGuide(prompts()[1], neon);
      await ownerEvent(f, 'next');
      assert.equal(prompts()[2], 'next');
    }
    await ownerEvent(f, 'again');
    assert.equal(prompts().at(-1), 'again');
  });

  for (const failedSwitch of [false, true]) test('SSH rechecks unsent team changes at reconnect' + (failedSwitch ? ' after a failed move' : ''), limits, async t => {
    const f = await fixture(t, { kind: 'ssh', initialRoles: {} }), { host, source } = f;
    f.project.ssh = { host: 'fixture' };
    f.active().remoteConnection = { connected: true, appliedRouting: host.routing.seatsInfo(f.project.id), async request() {} };
    const applied = Promise.withResolvers();
    const refresh = host.refreshRemoteRouting;
    host.refreshRemoteRouting = (...args) => {
      const result = refresh(...args);
      applied.resolve(result);
      return result;
    };
    f.connect = spec => launchRemote({ ...host, prepareAskpass: () => '', createRemoteCodexProcess() {}, refreshHandoff: null,
      RemoteConnection: class {
        constructor(_, options) { this.ready = Promise.resolve({ cwd: spec.cwd }); Object.assign(this, options); }
        connected = true;
        async request() { assert.fail('the channel opened with the current team'); }
      } }, spec, {});
    await f.owner('first');
    const seat = { model: 'gpt-5.4', effort: 'medium' };
    f.save(seat, true, { reviewer: { enabled: true } });
    await applied.promise;
    source.state('disconnected');
    if (failedSwitch) f.targetFailure = 'agy_auth_required';
    f.save(failedSwitch ? AGY : seat, true, { developer: { enabled: true } });
    await f.settle();
    if (failedSwitch) assert.equal(f.router.switchState('pane').outcome, 'failed');
    assert.match(f.active().remoteConnection.readingNote, /developer = /);
    for (let i = 0; i < 3; i++) {
      const current = f.runtimes.find(run => run.spec.runtimeSessionId === f.active().nativeRuntimeSessionId);
      assert.equal(current.provider, source.provider);
      await f.owner('continue');
      const note = current.sent.at(-1).roomNote;
      if (!i) {
        assert.match(note, /developer = /);
        assert.doesNotMatch(note, /reviewer = /);
      } else assert.equal(note, undefined);
      if (i < 2) { current.state('disconnected'); await f.settle(); }
    }
  });

  for (const kind of ['local', 'ssh']) test(kind + ' team changes reach only the remaining lead once after a failed switch and a takeover', limits, async t => {
    const f = await fixture(t, { kind }), { host } = f;
    const send = (text, shown) => f.router.send('pane', f.active().nativeRuntimeSessionId, { clientMessageId: randomUUID(), text, ...(shown && { shown }) }, 'owner');
    const initial = host.routing.sessionSnapshot(f.project.id, f.source.spec.sessionId).guide;
    const remote = { connected: true, appliedRouting: { conductor: true }, async request(_op, body) { this.guide = body.guide; } };
    if (kind === 'ssh') {
      f.active().remoteConnection = remote;
      f.project.ssh = { host: 'fixture' };
      f.connect = spec => launchRemote({ ...host, prepareAskpass: () => '', createRemoteAgyProcess() {}, refreshHandoff: null,
        RemoteConnection: class {
          constructor(_, options) { this.ready = Promise.resolve({ nativeAgent: spec.agent, cwd: spec.cwd }); Object.assign(this, options); }
        } }, spec, {});
    }
    f.save(CODEX, true, {});
    await f.settle();
    await send('first');
    f.targetFailure = 'agy_auth_required';
    f.save(AGY, true, { reviewer: { enabled: true, model: 'sonnet', effort: 'high' } });
    await f.settle();
    assert.equal(f.router.switchState('pane').outcome, 'failed');
    await send('next');
    const note = f.source.sent.at(-1).roomNote;
    assert.match(note, /reviewer = /);
    await send('again');
    assert.equal(f.source.sent.at(-1).roomNote, undefined);
    const guide = kind === 'ssh' ? remote.guide.text : receivedGuide(note);
    assert.match(guide, /^\| orchestrator \|.*Codex.*\| gpt-6\.2-sol · high \| this session \|/m);
    assert.match(guide, /^\| reviewer \|.*\| sonnet · high \|/m);
    if (kind === 'local') assert.equal(fs.readFileSync(initial.path, 'utf8'), initial.text);
    f.targetFailure = null;
    f.source.state('running');
    f.save(AGY, true, { backend: { enabled: true } });
    const { toAgent: agent, toPermissions: permissions } = f.router.switchState('pane');
    const during = send('during', { agent, permissions });
    await f.settle();
    assert.equal((await during).status, 'delivered');
    assert.equal(f.source.sent.at(-1).roomNote, undefined);
    const next = f.runtimes.at(-1), channel = f.active().remoteConnection;
    const context = kind === 'ssh' ? channel.readingNote : next.spec.context;
    assert.match(context, /backend = /);
    assert.match(kind === 'ssh' ? channel.guide.text : receivedGuide(context), /^\| orchestrator \|.*Antigravity.*\| gemini-3\.1-pro · high \| this session \|/m);
    await send('continue');
    assert.deepEqual(next.sent.map(({ text, roomNote }) => [text, roomNote]), [['during', undefined], ['continue', undefined]]);
  });

  for (const note of ['mode', 'first worker']) test('local ' + note + ' notes use the model applied in the running conversation', limits, async t => {
    const f = await fixture(t), seat = { model: 'gpt-5.4', effort: 'medium' };
    const send = text => f.router.send('pane', f.runtimeSessionId, { clientMessageId: randomUUID(), text }, 'owner');
    if (note === 'first worker') f.save(CODEX, true, {});
    await send('first');
    f.source.applyRouting = async options => options;
    const apply = t.mock.method(f.host.nativeSessions, 'applyRouting'), notify = t.mock.method(f.host, 'tellMode');
    f.save(seat);
    await apply.mock.calls.at(-1).result;
    assert.equal(f.source.spec.model, seat.model);
    if (note === 'first worker') await send('next');
    else for (const conductor of [false, true]) {
      f.save(seat, conductor);
      await notify.mock.calls.at(-1).result;
    }
    const message = f.source.sent.at(-1);
    assert.match(receivedGuide(message.roomNote ?? message.text), /^\| orchestrator \|.*Codex.*\| gpt-5\.4 · medium \| this session \|/m);
  });

  test('switch drafts stay in memory only', limits, async t => {
    const f = await fixture(t);
    f.draft = { version: 1, text: 'edit first', images: ['data:image/png;base64,AA=='], undelivered: [] };
    await f.switchToAgy();
    const folder = path.join(f.root, 'switch-drafts');
    assert.deepEqual([f.router.snapshot('pane').handoff.draft, fs.existsSync(folder)], [f.draft, false]);
  });

  test('exhausted recovery saves the original thread before stopping and never disables its restart', limits, async t => {
    const f = await fixture(t, { switchOptions: { maxRetries: 1 } });
    await f.switchToAgy();
    const writes = t.mock.method(f.host.store, 'setRestore'), stopped = [];
    f.onNativeEvent = event => {
      if (event.type === 'session.state' && event.payload.state === 'stopped') stopped.push(f.host.store.findTerminal().record.restore.threadId);
    };
    f.failResume = true;
    f.runtimes.at(-1).state('disconnected');
    await f.settle();
    assert.equal(f.router.switchState('pane').outcome, 'stopped');
    assert.deepEqual([stopped, writes.mock.calls.some(call => call.arguments[1].terminal === false)], [[f.source.provider], false]);
    f.host.quitting = true;
    await f.router.close();
    f.workspace.projects = [{ ...f.project, id: 'pane', restore: f.host.store.findTerminal().record.restore }];
    f.workspace.save();
    const { terminal, codex, agent = 'codex', threadId } = new WorkspaceStore(f.workspace.filename).findTerminal('pane').record.restore;
    assert.deepEqual([terminal, codex, agent, threadId], [true, true, 'codex', f.source.provider]);
  });

  test('the handoff contains inherited roles, Git totals and the whole owner and reply pair', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    const running = await startRole(f, 'Running fixture', 'qa'), unread = await startRole(f, 'Unread fixture', 'researcher'), read = await startRole(f, 'Read fixture', 'designer');
    for (const finished of [unread, read]) {
      f.finishRole(finished.id);
      f.active().calls.calls.get(finished.id).done = true;
    }
    await read.tools.role_result({ id: read.id });
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: randomUUID(), text: OWNER }, 'owner');
    await f.switchToAgy();
    const text = f.getHandoff();
    assert.equal(text.startsWith('\uFEFF'), process.platform === 'win32');
    assert.ok(Buffer.byteLength(text) <= 32 * 1024);
    for (const value of [role.id, 'Build a fixture', 'fixture-branch', 'fedcba9876543210',
      'Uncommitted files: 2', 'Unpushed commits: 3', OWNER, 'Original work is in the record.',
      running.id, 'Running fixture | running', unread.id, 'Unread fixture | ended, result not read yet']) assert.ok(text.includes(value), value);
    assert.ok(!text.includes(read.id));
    assert.match(f.active().nativeSpec.context, /taking over work in progress/i);
  });

  test('a newer routing save replaces a warm session and the file belongs to the latest target', limits, async t => {
    const f = await fixture(t), latest = { model: 'gemini-3-flash', effort: 'high' };
    f.source.state('running');
    f.stage = { agent: 'agy', started: Promise.withResolvers(), ready: Promise.withResolvers() };
    f.save(AGY);
    const first = await f.stage.started.promise;
    f.save(latest);
    assert.equal(f.active().agent, 'codex');
    f.stage.ready.resolve();
    await f.settle();
    assert.equal(first.closed, true);
    assert.equal(f.runtimes.at(-1).spec.model, latest.model);
    assert.equal(f.active().nativeSpec.model, latest.model);
    assert.deepEqual(f.source.sent, []);
    assert.match(f.getHandoff(), /gemini-3-flash/);
    assert.doesNotMatch(f.getHandoff(), /gemini-3\.1-pro/);
    assert.equal(fs.readdirSync(path.join(f.root, 'handoff', 'lead-switch')).length, 1);
  });

  test('the handoff pairs only this pane and session and includes the owner turn finished during warmup', limits, async t => {
    const f = await fixture(t);
    f.source.state('running');
    const ready = Promise.withResolvers();
    f.source.interrupt = () => ready.promise.then(() => f.source.state('idle'));
    f.save(AGY);
    const write = (id, body, pane, session, kind = 'owner_ask') => ({ id, kind, speaker_kind: kind === 'owner_ask' ? 'owner' : 'orchestrator',
      speaker_agent: 'codex', provider_session_id: session, body, turn_id: 'late-owner-turn', metadata: { terminalId: pane },
      occurred_at: Date.now(), provenance: 'native_event' });
    await f.memory.openProjectMemory(f.project, 'write', { entries: [
      write('late-owner', 'Late owner instruction for this pane.', 'pane', f.source.provider),
      write('late-reply', 'Late old lead reply for this pane.', 'pane', f.source.provider, 'orchestrator_reply'),
      write('other-pane', 'Private instruction in another pane.', 'elsewhere', f.source.provider),
      write('other-session', 'Private instruction in an earlier conversation.', 'pane', randomUUID()),
    ] });
    ready.resolve();
    await f.settle();
    const text = f.getHandoff();
    assert.match(text, /Late owner instruction for this pane\.[\s\S]*Late old lead reply for this pane\./);
    assert.doesNotMatch(text, /Private instruction/);
  });

  test('the handoff lists each unavailable project memory section and where to recover it', limits, async t => {
    const f = await fixture(t);
    const read = f.memory.openProjectMemory;
    f.memory.openProjectMemory = (project, op, ...args) => ['handoff', 'lead-handoff'].includes(op)
      ? Promise.reject(new Error('synthetic read failure')) : read(project, op, ...args);
    await f.switchToAgy();
    const text = f.getHandoff();
    for (const [section, tool] of [['Owner rules', 'memory_search'], ['Tasks', 'task_board'], ['Open issues', 'memory_search'],
      ['Failed checks', 'check_result'], ['Recent conversation', 'node:sqlite'], ['Earlier conversation', 'node:sqlite']]) {
      assert.match(text, new RegExp(`Omitted: .*${section}.*${tool}`, 'i'));
    }
  });

  for (const stalled of [false, true]) test(stalled ? 'a project record missing the short deadline is listed as omitted'
    : 'a record read within the shared deadline is included', limits, async t => {
    const f = await fixture(t), requested = Promise.withResolvers(), data = Promise.withResolvers();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const read = f.memory.openProjectMemory;
    f.memory.openProjectMemory = (project, op, args, ...rest) => {
      if (op !== 'handoff' || !args?.structured) return read(project, op, args, ...rest);
      requested.resolve();
      return data.promise;
    };
    const switching = f.switchToAgy();
    await requested.promise;
    if (stalled) t.mock.timers.tick(200);
    data.resolve({ available: true, sections: [{ title: 'Tasks', head: '## Tasks\n', items: ['- Delayed task\n'], total: 1 }] });
    await switching;
    assert.match(f.getHandoff(), stalled ? /Omitted: Tasks \(the record read timed out\).*task_board/ : /Delayed task/);
  });

  test('a delayed record worker leaves the already observed full turn in the handoff', limits, async t => {
    const f = await fixture(t), requested = Promise.withResolvers(), delayed = Promise.withResolvers();
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: randomUUID(), text: OWNER }, 'owner');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const open = f.memory.openProjectMemory;
    f.memory.openProjectMemory = (project, op, ...args) => {
      if (op !== 'lead-handoff') return open(project, op, ...args);
      requested.resolve();
      return delayed.promise;
    };
    const switching = f.switchToAgy();
    await requested.promise;
    t.mock.timers.tick(200);
    await switching;
    const handoff = f.getHandoff();
    assert.ok(handoff.includes(OWNER));
    assert.match(handoff, /> Original work is in the record\./);
    assert.match(handoff, /Omitted: Earlier conversation \(the record read timed out\)/);
    delayed.resolve({ available: false });
  });

  test('source limits and the file budget account for omitted earlier rounds, tasks and issues', limits, async t => {
    const f = await fixture(t);
    const timestamp = Date.now() - 1000;
    const add = index => ({ id: 'fixture-owner-' + index, kind: 'owner_ask', speaker_kind: 'owner', speaker_agent: 'codex', provenance: 'ipc_send',
      provider_session_id: f.source.provider, occurred_at: timestamp + index, turn_id: 'fixture-turn-' + index, body: 'Owner instruction ' + index,
      metadata: { terminalId: 'pane' } });
    const records = Array.from({ length: 18 }, (_, index) => {
      const input = add(index);
      return [input, { ...input, id: 'fixture-reply-' + index, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', body: 'Lead reply ' + index }];
    }).flat();
    assert.equal((await f.memory.openProjectMemory(f.project, 'write', { entries: records })).available, true);
    const location = resolveDbPath(f.project.path, { userData: f.root, create: false });
    using db = new DatabaseSync(location.dbPath);
    const addTask = db.prepare(`INSERT INTO tasks (id,title,description,status,created_at,updated_at,created_by)
      VALUES (?,?,'Fixture task','accepted',?,?,'orchestrator')`);
    const addBug = db.prepare(`INSERT INTO bugs (id,title,description,found_by_kind,created_at,updated_at)
      VALUES (?,?,'Fixture issue','reviewer',?,?)`);
    for (let index = 0; index < 15; index++) {
      addTask.run('fixture-task-' + index, 'Task ' + index + ' 文'.repeat(500), timestamp, timestamp + index);
      addBug.run('fixture-bug-' + index, 'Bug ' + index + ' 症'.repeat(220), timestamp, timestamp + index);
    }
    await f.switchToAgy();
    const text = f.getHandoff();
    const keptIssues = text.match(/^- Bug /gm)?.length ?? 0;
    assert.match(text, /Omitted: 6 of 15 rounds of Earlier conversation/);
    assert.match(text, /Omitted: 10 of 15 tasks of Tasks/);
    assert.match(text, /Omitted: part of 5 of 15 tasks of Tasks/);
    assert.match(text, new RegExp(`Omitted: ${15 - keptIssues} of 15 issues of Open issues`));
    assert.match(text, /Owner instruction 17/);
  });

  test('a conversation with no owner turn still hands over the project and sends nothing', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    assert.match(f.getHandoff(), /No paired owner rounds were available/);
    assert.match(f.getHandoff(), /fixture-branch/);
    assert.deepEqual(f.runtimes.flatMap(run => run.sent), []);
  });
  test('an unwritable handoff file keeps the source conversation open with a reason', limits, async t => {
    const f = await fixture(t);
    fs.writeFileSync(path.join(f.root, 'handoff', 'lead-switch'), 'Fixture: obstruct handoff directory.');
    await f.switchToAgy();
    assert.equal(f.active().agent, 'codex');
    assert.equal(f.source.closed, false);
    assert.equal(f.router.switchState('pane')?.cause, 'handoff_file_unavailable');
  });

  test('a cross-CLI switch creates no prompt or completion on either conversation', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    assert.deepEqual(f.runtimes.flatMap(run => run.sent), []);
    assert.ok(f.events.every(event => event.type !== 'turn.started'));
    assert.equal(f.completionArms, 0);
  });
  test('an owner quoting the handoff request keeps the owner identity in a native session', limits, async t => {
    const f = await fixture(t);
    const text = quotedPrompt;
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: 'owner-quote', text }, 'owner');
    await f.memory.openProjectMemory(f.project, 'handoff', {});
    const item = f.events.find(event => event.type === 'item.upsert' && event.payload.content?.clientMessageId === 'owner-quote');
    assert.ok(item);
    assert.notEqual(item.payload.content.leadHandoff, true);
    assert.deepEqual(f.rows().filter(row => row.body === text && row.kind !== 'legacy_round').map(row => row.speaker_kind), ['owner']);
  });

  test('handoff redacts credentials and keeps useful contact, path and host text', limits, async t => {
    const f = await fixture(t);
    await f.router.send('pane', f.runtimeSessionId, { clientMessageId: randomUUID(), text: 'Save the fixture reply' }, 'owner');
    await f.switchToAgy();
    const text = f.getHandoff();
    assert.match(text, /DEPLOY_TOKEN=<secret>/);
    assert.doesNotMatch(text, /handoff-fixture-secret/);
    assert.ok(text.includes('C:\\Users\\example\\work') && text.includes('10.20.30.40') && text.includes('build@example.test'));
  });

  test('the replacement tool process can read the role dispatched by the old lead', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    f.finishRole(role.id);
    await f.switchToAgy();
    assert.equal(f.active().agent, 'agy');
    assert.equal((await detachedResult(f, role.id)).answer, 'The old role finished this work.');
  });

  test('a role ending while the destination warms is inherited without starting a turn on the new lead', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    f.stage = { agent: 'agy', started: Promise.withResolvers(), ready: Promise.withResolvers() };
    const switching = f.switchToAgy(), target = await f.stage.started.promise;
    const old = f.active();
    f.finishRole(role.id);
    old.calls.calls.get(role.id).done = true;
    await f.host.roleEnded(old, f.project, { id: role.id, reason: 'exit', exitCode: 0 });
    assert.ok(!old.nativeSpec.handoffFile && !target.sent.length);
    f.stage.ready.resolve();
    await switching;
    assert.ok(f.getHandoff().includes(`${role.id} | developer | Build a fixture | ended, result not read yet`));
    assert.deepEqual(target.sent, []);
    assert.equal((await detachedResult(f, role.id)).answer, 'The old role finished this work.');
    assert.equal(f.completionArms, 0);
  });

  test('a signed role ending after the handoff was written is merged before the new lead takes input', limits, async t => {
    const f = await fixture(t), role = await startRole(f), other = await startRole(f, 'Still working', 'qa');
    f.beforeActivateNative = async spec => {
      const original = fs.readFileSync(spec.handoffFile, 'utf8');
      assert.ok(original.includes(`${role.id} | developer | Build a fixture | running`));
      f.finishRole(role.id);
      await f.host.roleEnded(f.active(), f.project, { id: role.id, reason: 'exit', exitCode: 0 });
    };
    await f.switchToAgy();
    const text = f.getHandoff();
    assert.ok(text.includes(`${role.id} | developer | Build a fixture | ended, result not read yet`));
    assert.ok(text.includes(`${other.id} | qa | Still working | running`));
    assert.equal(text.split(role.id).length, 2);
    assert.ok(Buffer.byteLength(text) <= 32 * 1024);
    assert.deepEqual(f.runtimes.flatMap(record => record.sent), []);
    assert.equal(f.completionArms, 0);
  });

  test('a native pane with a saved pending switch interrupts the restored source immediately', limits, async t => {
    const before = await fixture(t);
    before.source.state('running');
    before.save(AGY);
    const restore = structuredClone(before.host.store.findTerminal('pane').record.restore);
    assert.deepEqual(restore.pendingLeadSwitch, { fromAgent: 'codex', toAgent: 'agy' });
    await before.router.close();
    const f = await fixture(t, { initialSeat: AGY, restore });
    await f.settle();
    assert.equal(f.reconciles.length, 0);
    assert.equal(f.source.interrupts, 1);
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.runtimes.at(-1).sent.length, 0);
    assert.equal(f.host.store.findTerminal('pane').record.restore.pendingLeadSwitch, undefined);
  });

  test('a pane restored on another CLI than the seat resumes its conversation and then moves to the seat', limits, async t => {
    const before = await fixture(t);
    const restore = structuredClone(before.host.store.findTerminal('pane').record.restore);
    assert.equal(restore.pendingLeadSwitch, undefined);
    await before.router.close();
    // The seat was changed while the pane was not running: the restart resumes the conversation where it was, so the
    // move hands its context over, and the settings never name a lead other than the one that runs.
    const f = await fixture(t, { initialSeat: CLAUDE, conductor: false, restore });
    assert.equal(f.source.spec.agent, 'codex');
    assert.equal(f.source.provider, restore.threadId);
    f.source.state('idle');
    await f.settle();
    assert.equal(f.active().agent, 'claude');
    assert.equal(f.active().terminalId, 'pane');
    assert.equal(f.router.switchState('pane')?.phase ?? 'stable', 'stable');
  });

  test('a pane on another CLI than the seat also moves when the owner saves the project routing', limits, async t => {
    const f = await fixture(t, { initialSeat: AGY, conductor: false });
    assert.equal(f.active().agent, 'codex', 'a start alone moves nothing');
    f.save(AGY, false, { researcher: CLAUDE });
    await f.settle();
    assert.equal(f.active().agent, 'agy');
  });

  test('closing a pane and sweeping after startup remove only that pane and orphan switch handoffs', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    const file = f.active().nativeSpec.handoffFile, directory = path.dirname(file);
    const orphan = path.join(directory, `closed-pane-${randomUUID()}.md`);
    const neighbor = path.join(directory, `pane-extra-${randomUUID()}.md`);
    const unrelated = path.join(directory, 'notes.md');
    for (const entry of [orphan, neighbor, unrelated]) fs.writeFileSync(entry, 'fixture');
    await f.host.sweepLeadHandoffs?.(new Set(['pane', 'pane-extra']));
    assert.ok(!fs.existsSync(orphan));
    f.host.disposeTerminal('pane');
    assert.ok(!fs.existsSync(file));
    assert.ok(fs.existsSync(neighbor) && fs.existsSync(unrelated));
  });

  test('a successful replacement removes only earlier handoffs belonging to its pane', limits, async t => {
    const f = await fixture(t);
    await f.switchToAgy();
    const first = f.active().nativeSpec.handoffFile, folder = path.dirname(first);
    const neighbor = path.join(folder, `pane-extra-${randomUUID()}.md`);
    const unrelated = path.join(folder, 'notes.md');
    for (const file of [neighbor, unrelated]) fs.writeFileSync(file, 'fixture');
    f.beforeActivateNative = async spec => {
      assert.ok(fs.existsSync(first), 'the old handoff stays until activation succeeds');
      assert.ok(fs.existsSync(spec.handoffFile));
    };
    f.save(CODEX); await f.settle();
    const latest = f.active().nativeSpec.handoffFile;
    assert.notEqual(latest, first);
    assert.equal(fs.existsSync(first), false);
    assert.ok(fs.existsSync(latest) && fs.existsSync(neighbor) && fs.existsSync(unrelated));
  });

  test('opening the original conversation waits for native process exit, reuses one pane and persists the exact thread', limits, async t => {
    const f = await fixture(t), exited = Promise.withResolvers(), switched = Promise.withResolvers();
    const close = f.source.close;
    const closing = Promise.withResolvers();
    f.source.close = async () => { closing.resolve(); await exited.promise; close(); };
    f.onNativeEvent = event => {
      if (event.type === 'switch.updated' && event.payload.outcome === 'switched') switched.resolve(event.payload);
    };
    f.beforeActivateNative = async spec => { spec.cwd = path.join(f.project.path, 'destination'); };
    f.save(AGY);
    try {
      await closing.promise;
      assert.equal(f.source.closed, false);
      assert.equal(f.router.switchState('pane').phase, 'switching');
      assert.equal(f.project.terminals?.length ?? 0, 0, 'no pane is created while the old process is closing');
      exited.resolve();
      const { changeId } = await switched.promise;
      const open = () => f.router.openPrevious('pane', changeId);
      const results = Promise.allSettled([open(), open()]);
      const [first, second] = await results;
      assert.equal(first.status, 'fulfilled', first.reason?.message);
      assert.deepEqual(second, first);
      assert.equal(await open(), first.value);
      assert.equal(f.project.terminals.length, 1);
      assert.equal(f.runtimes.at(-1).provider, f.source.provider);
      assert.equal(f.runtimes.at(-1).spec.cwd, f.source.spec.cwd);
      const reloaded = new WorkspaceStore(f.workspace.filename, { report: assert.fail });
      assert.deepEqual(reloaded.findTerminal(first.value).record.restore, {
        terminal: true, codex: true, cwd: f.source.spec.cwd, threadId: f.source.provider, nativeTransport: 'codex-app-server',
      });
    } finally { exited.resolve(); }
  });

  for (const kind of ['ssh', 'local']) test(`${kind} role lost after /new ends only for the conversation that launched it`, limits, async t => {
    const f = await fixture(t, { kind }), { host, project, source } = f, old = f.active(), id = randomUUID();
    const refused = [], exits = [];
    Object.assign(host, { AgentCalls, dispatchRefused: value => refused.push(value) }, createDispatchIntake(host));
    t.after(() => { host.disposeDispatchInbox(); old.calls?.dispose(); });
    if (kind === 'ssh') {
      old.remoteConnection = { onExit: callback => exits.push(callback) };
      const close = source.close;
      source.close = () => { close(); for (const exit of exits) exit(); };
    }
    const requested = { model: CODEX.model, effort: 'high', fast: false };
    host.acceptDispatchEvent(old, project, { type: 'dispatch-declared', id, sessionKey: old.sessionKey, projectId: 'pane', source: 'dispatch',
      agent: 'codex', role: '执行', title: 'Work', cwd: project.path, worktree: project.path, helperPid: 1, requested, at: Date.now() });
    const call = old.calls.byId('dispatch:' + id);
    assert.ok(call?.starting);
    const next = await f.router.newConversation('pane', old.nativeRuntimeSessionId);
    if (kind === 'local') await old.calls.dispatchLost({ type: 'dispatch-end', id, reason: 'error', ...requested });
    await f.router.send('pane', next.runtimeSessionId, { clientMessageId: randomUUID(), text: 'unrelated' }, 'owner');
    await host.flushRoleEnds('pane');
    assert.deepEqual([call.done, f.runtimes.at(-1).sent.map(m => m.text), refused.map(r => r.id)], [true, ['unrelated'], [id]]);
  });

  for (const [kind, fresh] of [['local', true], ['local', false], ['ssh', true]]) {
    test(`${kind} developer handback follows the lead switch once ${fresh ? 'after /new' : 'in the original conversation'}`, limits, async t => {
      const f = await fixture(t, { kind }), { host, project, router } = f, old = f.active(), marked = new Set();
      Object.assign(host, createDispatchIntake(host), { AgentCalls, bindRoleConversation, sameDirectory, dispatchRefused: assert.fail,
        hasRoleNotice: (_, key) => marked.has(key.id), markRoleNotice: (_, key) => marked.add(key.id) });
      t.after(() => { host.disposeDispatchInbox(); f.active().calls?.dispose(); });
      host.bindRoleDelivery(old, project, f.source.provider);
      const original = old.roleDeliveryId;
      if (fresh) await router.newConversation('pane', f.runtimeSessionId);
      const send = text => router.send('pane', f.active().nativeRuntimeSessionId, { clientMessageId: randomUUID(), text }, 'owner');
      await send('build');
      const lead = f.active();
      const id = kind === 'local' ? (await startRole(f)).id : randomUUID();
      if (kind === 'ssh') {
        host.acceptDispatchEvent(lead, project, { type: 'dispatch-declared', id, sessionKey: lead.sessionKey, projectId: 'pane', source: 'dispatch',
          agent: 'codex', role: '执行', seat: 'developer', title: 'Build', cwd: project.path, worktree: project.path, helperPid: 1, requested: { ...CODEX, fast: false }, at: Date.now() });
        assert.ok(lead.calls.byId('dispatch:' + id)?.starting);
      }
      await f.switchToAgy();
      assert.equal(f.active().agent, 'agy', router.switchState('pane')?.cause);
      await send('continue');
      if (kind === 'local') f.finishRole(id);
      const end = { id, reason: 'exit', exitCode: 0 };
      await host.roleEnded(lead, project, end);
      await host.roleEnded(f.active(), project, end);
      await host.flushRoleEnds('pane');
      assert.deepEqual(f.runtimes.map(run => run.sent.filter(m => m.clientMessageId === id).length), fresh ? [0, 0, 1] : [0, 1]);
      if (kind === 'local') {
        assert.equal(old.roleDeliveryId, original);
        assert.ok(lead.roleDeliveryId && (!fresh || lead.roleDeliveryId !== original));
        assert.equal(roleConversation(f.active().bootstrapFile, project.path)?.id, lead.roleDeliveryId);
      }
    });
  }

  test('starting a new conversation in the same pane does not inherit the previous roles', limits, async t => {
    const f = await fixture(t), role = await startRole(f);
    await f.router.newConversation('pane', f.runtimeSessionId);
    assert.deepEqual((await f.roleTools(f.active().bootstrapFile).roles_status()).roles, []);
    await assert.rejects(f.roleTools(f.active().bootstrapFile).role_result({ id: role.id }), /No role run/);
  });

  test('switching keeps the pane manifest and actual pane disposal revokes it', limits, async t => {
    const f = await fixture(t);
    await startRole(f);
    const file = path.join(f.runtimeDir, 'lead-runs-pane.json');
    await f.switchToAgy();
    assert.ok(fs.existsSync(file));
    f.host.disposeTerminal('pane');
    assert.equal(fs.existsSync(file), false);
  });

  test('turning conductor mode off during a cross-CLI switch does not stop the same turn twice', limits, async t => {
    const f = await fixture(t);
    f.source.begin();
    f.save(AGY);
    assert.equal(f.source.interrupts, 1);
    f.save(AGY, false); await f.settle();
    assert.equal(f.source.interrupts, 1);
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.router.switchState('pane')?.phase, 'stable');
    assert.ok(!f.source.sent.some(message => /native mode/.test(message.text)));
    assert.equal(f.host.store.findTerminal('pane').record.restore.pendingLeadSwitch, undefined);
  });

  test('a seat on another CLI saved with conductor mode off moves the lead just the same', limits, async t => {
    const f = await fixture(t, { conductor: false });
    f.save(AGY, false); await f.settle();
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.active().terminalId, 'pane');
    assert.deepEqual(f.source.sent, []);
    // Turning conductor mode on afterwards moves nothing: the lead is on its seat.
    f.save(AGY); await f.settle();
    assert.equal(f.active().agent, 'agy');
    assert.equal(f.router.switchState('pane')?.phase ?? 'stable', 'stable');
  });

}
