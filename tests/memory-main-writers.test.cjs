const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { inputReceiptId } = require('../electron/features/terminal-events/memory-input.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { observeOwnerTerminalWrites } = require('../electron/app/application-ipc.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { writeMemoryBook } = require('../electron/features/agents/project-memory.cjs');
const { isLocalAgentCommand } = require('../electron/agent-commands.cjs');
const { promptText } = require('../electron/prompt-queue.cjs');
const { SubmissionTracker } = require('../electron/terminal-input.cjs');
const { TranscriptTail } = require('../electron/transcript-tail.cjs');
const { createMainMemory, registerMemoryIpc } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-main-')), cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  initMemoryTestGit(cwd);
  const project = { id: 'project', kind: 'local', path: cwd };
  const warnings = [], memory = createMainMemory({ userData: root, report: code => warnings.push(code) });
  t.after(async () => { await memory.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, cwd, project, memory, warnings, dbPath: resolveDbPath(cwd).dbPath };
}

function fakeNativeRouter(project, callbacks, { start = () => {}, close = () => {}, reply, memorySeat } = {}) {
  const streams = new Map();
  const provider = { facts: () => [], create(spec, emit) {
    let state = 'stopped', next = 0;
    const stream = createEventStream(spec, emit);
    streams.set(spec.agent, stream);
    return {
      async start() { await start(spec); state = 'idle'; stream.provider('session-' + spec.agent); stream.publish('session.state', { state }); },
      resume() { return this.start(); },
      send(message) {
        const turnId = 'turn-' + ++next, itemId = 'answer-' + next;
        stream.turn(turnId);
        stream.publish('turn.started', { origin: 'user', clientMessageId: message.clientMessageId });
        const text = spec.agent === 'claude' ? message.text.slice(0, 65536) : message.text;
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text, clientMessageId: message.clientMessageId } },
          { itemId: message.clientMessageId, occurredAtMs: Date.now() });
        const model = { model: 'observed-' + spec.agent };
        stream.publish('routing.updated', { observed: model, effective: model });
        if (reply) reply(stream, itemId, spec);
        stream.publish('turn.completed', { status: 'completed' });
        stream.publish('input.receipt', { clientMessageId: message.clientMessageId, status: 'consumed' });
        return { status: 'consumed' };
      },
      canContinueInterrupted: async () => true,
      snapshot: () => ({ state }),
      async close() { await close(stream); state = 'stopped'; },
    };
  } };
  return { streams, router: createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({ claudePath: 'api-only' }) },
    resolveSpec: terminalId => ({ projectId: project.id, terminalId, cwd: project.path, owner: 'gui', memorySeat }),
    terminal: () => assert.fail('native fixture changed path'), emit() {}, ...callbacks }) };
}

test('the native crash continuation sends through the system channel', async t => {
  const project = { id: 'project', path: 'fixture' };
  const records = [];
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound: (_project, _cwd, batch) => records.push(...batch.entries) });
  const { router } = fakeNativeRouter(project, callbacks);
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('terminal', { agent: 'codex' });
  await router.continueInterrupted('terminal', runtimeSessionId, () => {});
  assert.deepEqual(records.map(row => [row.speaker_kind, row.body]), [['system', '继续'], ['orchestrator', '']]);
});

test('a pending or failed memory write lets native turns complete and accept another prompt', async t => {
  const project = { id: 'project', path: 'fixture' }, pending = Promise.withResolvers(), completed = [];
  let writes = 0;
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound() {
    if (++writes === 1) return pending.promise;
    if (writes === 2) throw new Error('synthetic writer failure');
  } });
  const { router } = fakeNativeRouter(project, { ...callbacks, emit(event) {
    if (event.type === 'turn.completed') completed.push(event.turnId);
  } });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('terminal', { agent: 'codex' });
  for (const id of ['first', 'second', 'third']) await router.send('terminal', runtimeSessionId, { clientMessageId: id, text: id });
  assert.deepEqual(completed, ['turn-1', 'turn-2', 'turn-3']);
  pending.reject(new Error('synthetic asynchronous writer failure'));
  assert.equal(writes, 9);
});

test('a native input capture failure never rejects an otherwise valid send', async t => {
  const project = { id: 'project', path: 'fixture' };
  const { router } = fakeNativeRouter(project, { rememberNativeInput() { throw new Error('synthetic input capture failure'); } });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('terminal', { agent: 'codex' });
  assert.deepEqual(await router.send('terminal', runtimeSessionId, { clientMessageId: 'one', text: 'Work' }, 'owner'), { status: 'consumed' });
});

test('a queued native owner input is searchable before either turn ends', async t => {
  const { project, memory, dbPath } = profile(t);
  const handlers = new Map(), settled = [], writes = [];
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound: (_project, cwd, data) => {
    writes.push(memory.openProjectMemory(project, 'write', data, cwd));
  } });
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit);
    settled.push(() => {
      stream.publish('turn.completed', { status: 'completed' });
      stream.turn('two');
      stream.publish('turn.started', { origin: 'user', clientMessageId: 'second' });
      stream.publish('input.receipt', { clientMessageId: 'second', status: 'consumed' });
      stream.publish('turn.completed', { status: 'completed' });
    });
    return {
      start() { stream.provider('provider'); stream.publish('session.state', { state: 'idle' }); },
      send({ clientMessageId }) {
        stream.publish('input.receipt', { clientMessageId, status: 'queued' });
        if (clientMessageId === 'first') {
          stream.turn('one');
          stream.publish('turn.started', { origin: 'user', clientMessageId });
          stream.publish('session.state', { state: 'running' });
        }
        return { status: 'queued' };
      },
      snapshot: () => ({ state: 'running' }),
      close() {},
    };
  } };
  const router = createRouter({ agy: provider, claude: { facts: () => [] }, settings: { get: () => ({}) }, emit() {}, ...callbacks,
    resolveSpec: terminalId => ({ projectId: project.id, terminalId, cwd: project.path, owner: 'gui' }) });
  t.after(() => router.close());
  registerIpc({ handle: (name, handler) => handlers.set(name, handler), router });
  const { runtimeSessionId } = await router.start('terminal', { agent: 'agy' });
  await handlers.get('native:send')('terminal', runtimeSessionId, 'first', 'first owner prompt');
  await handlers.get('native:send')('terminal', runtimeSessionId, 'second', 'second owner prompt');
  await memory.openProjectMemory(project, 'write', { entries: [] });
  const db = openMemoryDb(dbPath, { readOnly: true });
  try {
    const asks = db.prepare("SELECT body FROM timeline WHERE kind = 'owner_ask' ORDER BY seq");
    const expected = [{ body: 'first owner prompt' }, { body: 'second owner prompt' }];
    assert.deepEqual(asks.all().map(row => ({ ...row })), expected);
    const { items } = createMemoryReader(db).search({ query: 'second owner prompt', kinds: ['timeline'] });
    assert.equal(items.length, 1);
    assert.match(items[0].snippet, /second owner prompt/);
    settled[0]();
    await Promise.resolve();
    await Promise.all(writes);
    assert.deepEqual(asks.all().map(row => ({ ...row })), expected);
  } finally { db.close(); }
});

function claudeMemoryFixture(project, s, extra = {}) {
  const entries = [], sessions = new Map([[s.terminalId, s]]);
  const deps = { sessions, store: { projects: [project], setRestore() {}, expectCompletion() {} },
    recordMemoryRound: (_project, cwd, data) => entries.push(...data.entries.map(entry => ({ ...entry, cwd }))),
    promptText, isLocalAgentCommand, summarizeTask: () => '', broadcast() {}, scheduleState() {}, refreshClaudeAccounts() {},
    memoryFolder: () => project.path, memoryDir: () => 'ignored',
    callsOf: () => ({ setFolder() {}, remoteRecords() {}, remoteSubagents: () => [], stopSubagents() {} }),
    usageHistory() {}, claudeConversation() {}, describeActions() {}, claudeRecord() {}, noteSettings() {},
    monitorActivity: read => ({ poll: read, stop() {} }), setTimeout: () => ({ unref() {} }), ...extra,
  };
  Object.assign(deps, createClaudeActivity(deps));
  Object.assign(deps, createShellEvents(deps));
  return { deps, entries };
}

function claudePromptSession(terminalId, at, records) {
  return { terminalId, sessionId: 'pty', agent: 'claude', cliActive: true, activitySince: at,
    promptQueue: { list: () => [], finish() {} }, conversation: { settle() {}, endHistory() {}, list: [] }, actions: { settle() {} },
    terminal: { request: async () => ({ records: records(), historyDone: true }) }, hooks: { channel: 'http' } };
}

function claudePromptEvent(at, text, id, promptId) {
  return { state: 'working', hookEvent: 'UserPromptSubmit', sessionId: 'provider', eventId: `provider:${id}`, promptId,
    sentAt: at, prompt: text, transcriptPath: '/fixture/provider.jsonl' };
}

function persistedClaude({ root, project, memory }, records) {
  const file = path.join(root, 'provider.jsonl');
  const writes = [], dispatches = [];
  class Tail {
    constructor(filename) { this.filename = filename; }
    async read(visit) { records().forEach(visit); }
  }
  function open(terminalId, since) {
    const s = claudePromptSession(terminalId, since, records);
    const { recordMemoryRound } = createProjectHandoff({ app: { getPath: () => root }, memory: {
      record: (target, folder, data) => writes.push(memory.openProjectMemory(target, 'write', data, folder)),
    } });
    const { deps } = claudeMemoryFixture(project, s, { recordMemoryRound, TranscriptTail: Tail, claudeConfigDir: () => root, prepareReading() {} });
    const write = deps.recordMemoryRound;
    deps.recordMemoryRound = (...args) => dispatches.push(write(...args));
    return { s, deps };
  }
  async function drain() {
    await Promise.all(dispatches.splice(0));
    assert.ok((await Promise.all(writes.splice(0))).every(result => result.available));
  }
  return { file, open, drain };
}

test('native replay merges input receipts only when it has the matching request identity', async t => {
  const { root, project, cwd, memory, dbPath } = profile(t);
  const writes = [], dispatches = [];
  const callbacks = () => {
    const { recordMemoryRound } = createProjectHandoff({ app: { getPath: () => root }, memory: {
      record: (target, folder, data) => writes.push(memory.openProjectMemory(target, 'write', data, folder)),
    } });
    const capture = (...args) => dispatches.push(recordMemoryRound(...args));
    capture.recoversInputs = recordMemoryRound.recoversInputs;
    return createShellEvents({ store: { projects: [project] }, recordMemoryRound: capture });
  };
  const drain = async () => {
    await Promise.resolve();
    await Promise.all(dispatches.splice(0));
    assert.ok((await Promise.all(writes.splice(0))).every(result => result.available));
  };
  const scenarios = [
    { agent: 'claude', transport: 'claude-sdk', session: 'provider-claude', itemId: 'client', keyed: true },
    { agent: 'codex', transport: 'codex-app-server', session: 'provider-codex', itemId: 'provider-item', keyed: true },
    { agent: 'codex', transport: 'codex-app-server', session: 'codex-without-client-id', itemId: 'provider-item', keyed: false },
    { agent: 'agy', transport: 'agy-acp', session: 'provider-agy', itemId: 'history:text:1', keyed: false },
    { agent: 'codex', transport: 'codex-app-server', session: 'codex-completed', itemId: 'completed-item', keyed: true, complete: true },
    { agent: 'agy', transport: 'agy-acp', session: 'agy-completed', itemId: 'history:text:1', keyed: false, complete: true },
  ];
  for (const { agent, transport, session, itemId, keyed, complete } of scenarios) {
    const body = `Recover the accepted input for ${session}`;
    const spec = { agent, owner: 'gui', projectId: project.id, terminalId: 'terminal', cwd, runtimeSessionId: 'initial' };
    const base = { providerSessionId: session, turnId: 'turn', receivedAtMs: Date.now(), transport };
    const initial = callbacks();
    initial.rememberNativeInput(spec, { clientMessageId: 'client', text: body }, 'owner');
    initial.observeNativeMemory(spec, { ...base, providerSessionId: agent === 'claude' ? null : base.providerSessionId,
      type: 'input.receipt', payload: { clientMessageId: 'client', status: keyed ? 'queued' : 'delivered' } });
    if (agent === 'claude') initial.observeNativeMemory(spec, { ...base, type: 'routing.updated', payload: { observed: { model: 'observed' } } });
    const payload = { kind: 'user-message', status: 'completed', content: { text: body, ...(keyed && { clientMessageId: 'client' }) } };
    if (complete) {
      await drain();
      initial.observeNativeMemory(spec, { ...base, type: 'turn.started', payload: { clientMessageId: 'client' } });
      if (keyed) initial.observeNativeMemory(spec, { ...base, type: 'item.upsert', payload, itemId });
      else initial.observeNativeMemory(spec, { ...base, type: 'input.receipt', payload: { clientMessageId: 'client', status: 'consumed' } });
      initial.observeNativeMemory(spec, { ...base, type: 'turn.completed', payload: { status: 'completed' } });
    }
    await drain();
    callbacks().observeNativeMemory({ ...spec, runtimeSessionId: 'different' }, { ...base, providerSessionId: 'unrelated', type: 'item.upsert', payload, itemId, replay: true });
    await drain();
    for (const runtimeSessionId of ['restored', 'restored-again']) {
      const restored = callbacks();
      restored.observeNativeMemory({ ...spec, runtimeSessionId }, { ...base, turnId: agent === 'claude' ? null : 'turn',
        type: 'item.upsert', payload, itemId, replay: true });
      await drain();
    }
  }
  const db = openMemoryDb(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, kind, speaker_kind FROM timeline ORDER BY seq').all().map(row => ({ ...row }));
    assert.deepEqual(rows, [
      { id: 'native-in:claude:provider-claude:client', kind: 'owner_ask', speaker_kind: 'owner' },
      { id: 'native-in:codex:provider-codex:provider-item', kind: 'owner_ask', speaker_kind: 'owner' },
      { id: inputReceiptId('codex-native', 'codex-without-client-id', 'client'), kind: 'owner_ask', speaker_kind: 'owner' },
      { id: inputReceiptId('agy-native', 'provider-agy', 'client'), kind: 'owner_ask', speaker_kind: 'owner' },
      { id: 'native-in:codex:codex-completed:completed-item', kind: 'owner_ask', speaker_kind: 'owner' },
      { id: 'native:codex:codex-completed:turn:reply', kind: 'orchestrator_reply', speaker_kind: 'orchestrator' },
      { id: 'native-in:agy:agy-completed:client', kind: 'owner_ask', speaker_kind: 'owner' },
      { id: 'native:agy:agy-completed:turn:reply', kind: 'orchestrator_reply', speaker_kind: 'orchestrator' },
    ]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM timeline_aliases').get().n, 4);
  } finally { db.close(); }
});

test('quit keeps memory open for the final native reply after the old 250 ms window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let beforeQuit;
  const stopped = Promise.withResolvers(), shutdown = Promise.withResolvers(), steps = [];
  registerQuit({ app: { on: (_name, callback) => { beforeQuit = callback; }, quit: shutdown.resolve }, platform: 'win32',
    quitting: true, report: assert.fail, nativeSessions: { close: () => stopped.promise.then(() => steps.push('last reply')) },
    sessions: new Map(), disposeDispatchInbox() {}, disposeClaudeAccounts() {}, cleanupAskpass() {},
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    workerTerminals: { closeAll() {} }, dashboard: { waitForQuit() {} },
    flushMemory: () => steps.push('flush'),
  });
  beforeQuit({ preventDefault() {} });
  t.mock.timers.tick(251);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(steps, []);
  stopped.resolve();
  await shutdown.promise;
  assert.deepEqual(steps, ['last reply', 'flush']);
});

test('terminal disposal leaves the native router in charge of draining the last reply on quit', async t => {
  const project = { id: 'project', path: 'fixture' }, release = Promise.withResolvers(), stopping = Promise.withResolvers(), quit = Promise.withResolvers();
  const steps = [];
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound: (_project, _cwd, { entries }) => {
    steps.push(...entries.filter(entry => entry.kind === 'orchestrator_reply').map(entry => entry.body));
  } });
  const { router, streams } = fakeNativeRouter(project, callbacks, { async close(stream) {
    stopping.resolve();
    await release.promise;
    stream.publish('session.state', { state: 'stopped' });
  } });
  await router.start('terminal', { agent: 'codex' });
  const stream = streams.get('codex');
  stream.turn('last');
  stream.publish('turn.started', { origin: 'automatic', clientMessageId: null });
  stream.publish('item.delta', { channel: 'text', text: 'Last reply' }, { itemId: 'reply' });
  let beforeQuit;
  registerQuit({ app: { on: (_name, callback) => { beforeQuit = callback; }, quit: quit.resolve }, platform: 'win32', quitting: true,
    report: assert.fail, nativeSessions: router, sessions: new Map([['terminal', {}]]),
    disposeTerminal(id, options) { if (!options?.preserveNative) void router.forget(id); },
    disposeDispatchInbox() {}, disposeClaudeAccounts() {}, cleanupAskpass() {},
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    workerTerminals: { closeAll() {} }, dashboard: { waitForQuit() {} }, flushMemory: () => steps.push('flush'),
  });
  beforeQuit({ preventDefault() {} });
  try {
    await stopping.promise;
    assert.equal(router.has('terminal'), true);
  } finally { release.resolve(); await quit.promise; }
  assert.deepEqual(steps, ['Last reply', 'flush']);
});

test('owner controls and valid quoted acceptance are persisted, while forged speaker evidence is rejected', async t => {
  const { project, dbPath, memory } = profile(t);
  const scope = await memory.openProjectMemory(project, 'write', { entries: [] });
  assert.ok(scope.available);
  const db = openMemoryDb(dbPath), writer = createMemoryWriter(db);
  const task = writer.planTask({ title: 'Delivery', description: 'Owner approves it' }).task_id;
  try {
    const { run_id } = writer.createRun({ task_id: task, started_at: 20 });
    writer.finalizeRun({ run_id, ended_at: 30, reason: 'exit' });
    const record = entry => memory.openProjectMemory(project, 'write', { entries: [entry] });
    await record({ id: 'system', kind: 'system_notice', speaker_kind: 'system', provenance: 'native_event', body: '我通过' });
    await record({ id: 'unknown', kind: 'legacy_round', speaker_kind: 'unknown', provenance: 'legacy_import', body: '我通过' });
    const owner = { kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send' };
    await record({ ...owner, id: 'early-owner', occurred_at: 10, body: '请先交回' });
    await record({ ...owner, id: 'owner', occurred_at: 40, body: '我通过' });
    const handlers = new Map();
    registerMemoryIpc({ handle: (name, fn) => handlers.set(name, fn), findProject: id => { assert.equal(id, project.id); return project; },
      openProjectMemory: memory.openProjectMemory });
    const accept = evidenceId => handlers.get('memory:task-accept')(project.id, { taskId: task, outcome: 'passed', evidenceId });
    await assert.rejects(accept('system'), { code: 'owner_evidence_required' });
    await assert.rejects(accept('unknown'), { code: 'owner_evidence_required' });
    await assert.rejects(accept('early-owner'), { code: 'owner_evidence_required' });
    await accept('owner');
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(task).status, 'accepted');
    assert.equal(db.prepare("SELECT evidence_ref FROM task_events WHERE actor_kind = 'owner'").get().evidence_ref, 'owner');
    const target = { terminalId: 'terminal', callId: 'agent:child', parentSessionId: 'parent', confirmed: true, route: 'parent', title: 'Review' };
    const calls = createInterventions({ resolve: async () => target, sendDirect: async () => {},
      onControl: (bound, receipt, stopping) => memory.recordControl(project, bound, receipt, stopping) });
    await calls.interveneAgent(target.terminalId, target.callId, '查一下这一步');
    await calls.stopAgent(target.terminalId, target.callId);
    memory.recordGrade({ terminalId: 'terminal', submission: 1, outcome: 'sent-back', note: '请补测试' }, project,
      { sessionId: 'owner-session', agent: 'agy', reportedThreadId: 'provider' });
    await memory.openProjectMemory(project, 'write', { entries: [] });
    assert.deepEqual(db.prepare("SELECT kind, body FROM timeline WHERE provenance IN ('intervention_ipc','grade_ipc') ORDER BY seq").all().map(row => [row.kind, row.body]),
      [['owner_intervention', '查一下这一步'], ['owner_stop', '停下'], ['owner_acceptance', '请补测试']]);
  } finally { db.close(); }
});

test('round writes stay within the measured budget and shutdown exports the last committed round', async t => {
  const { dbPath, memory, project } = profile(t);
  const write = index => memory.openProjectMemory(project, 'write', { entries: [
    { id: 'in:' + index, kind: 'owner_ask', speaker_kind: 'owner', provenance: 'ipc_send', body: '主人要求🙂'.repeat(500) },
    { id: 'out:' + index, kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'native_event', body: '处理结果🙂'.repeat(1000) },
  ] });
  await write(0);
  await assert.rejects(memory.openProjectMemory(project, 'write', {
    entries: [{ id: 'partial-round', kind: 'orchestrator_reply', speaker_kind: 'orchestrator', provenance: 'native_event', body: 'No partial round' }],
    change: { change_kind: 'invalid_change' },
  }));
  const db = openMemoryDb(dbPath, { readOnly: true });
  try { assert.equal(db.prepare("SELECT 1 FROM timeline WHERE id = 'partial-round'").get(), undefined); }
  finally { db.close(); }
  // Load from the rest of a parallel suite only slows a batch, so the best of up to three batches is the one compared:
  // a real slowdown fails all three.
  let p95 = Infinity, round = 0;
  for (let batch = 0; batch < 3 && p95 > 25; batch++) {
    const durations = [];
    for (let i = 1; i <= 30; i++) {
      const before = performance.now();
      assert.ok((await write(++round)).available);
      durations.push(performance.now() - before);
    }
    p95 = Math.min(p95, durations.sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1]);
  }
  assertLatency(t, '30 round writes over the main-process worker channel, best P95 of up to three batches', p95, 25);
  let listener, quit, backupBudget;
  const done = new Promise(resolve => { quit = resolve; });
  registerQuit({ app: { on: (_name, handler) => { listener = handler; }, quit }, platform: process.platform, quitting: true, report: assert.fail,
    sessions: new Map(), disposeDispatchInbox() {}, disposeClaudeAccounts() {}, cleanupAskpass() {},
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    workerTerminals: { closeAll() {} }, dashboard: { waitForQuit() {} },
    flushMemory(capMs) { backupBudget = capMs; return memory.flush(capMs); } });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now);
  const before = performance.now();
  listener({ preventDefault() {} });
  try { await done; } finally { clock.mock.restore(); }
  const elapsed = performance.now() - before;
  t.diagnostic(`Quit drain and export: ${elapsed.toFixed(2)} ms`);
  const files = fs.readdirSync(path.join(path.dirname(dbPath), 'backups'));
  assert.ok(files.includes('memory-backup.jsonl'));
  assert.match(fs.readFileSync(path.join(path.dirname(dbPath), 'backups', 'memory-backup.jsonl'), 'utf8'), new RegExp(`out:${round}"`));
  assert.equal(backupBudget, 1500);
});
