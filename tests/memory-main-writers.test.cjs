const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createClaudeActivity } = require('../electron/features/terminal-events/claude-activity.cjs');
const { createInterventions } = require('../electron/features/agents/interventions.cjs');
const { observeOwnerTerminalWrites } = require('../electron/app/application-ipc.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { createProjectHandoff } = require('../electron/app/project-handoff.cjs');
const { writeMemoryBook } = require('../electron/features/agents/project-memory.cjs');
const { isLocalAgentCommand } = require('../electron/agent-commands.cjs');
const { promptText } = require('../electron/prompt-queue.cjs');
const { SubmissionTracker } = require('../electron/terminal-input.cjs');
const { createMainMemory, registerMemoryIpc } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

function profile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-main-')), cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  execFileSync('git', ['init', '--quiet', '--template='], { cwd, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-global-config') } });
  const project = { id: 'project', kind: 'local', path: cwd };
  const warnings = [], memory = createMainMemory({ userData: root, report: code => warnings.push(code) });
  t.after(async () => { await memory.flush(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, cwd, project, memory, warnings, dbPath: resolveDbPath(cwd).dbPath };
}

function fakeNativeRouter(project, callbacks, { start = () => {}, reply } = {}) {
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
        stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: message.text.slice(0, 16), clientMessageId: message.clientMessageId } },
          { itemId: message.clientMessageId });
        const model = { model: 'observed-' + spec.agent };
        stream.publish('routing.updated', { observed: model, effective: model });
        if (reply) reply(stream, itemId, spec);
        stream.publish('turn.completed', { status: 'completed' });
        stream.publish('input.receipt', { clientMessageId: message.clientMessageId, status: 'consumed' });
        return { status: 'consumed' };
      },
      canContinueInterrupted: async () => true,
      snapshot: () => ({ state }),
      async close() { state = 'stopped'; },
    };
  } };
  return { streams, router: createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({ claudePath: 'api-only' }) },
    resolveSpec: terminalId => ({ projectId: project.id, terminalId, cwd: project.path, owner: 'gui' }),
    terminal: () => assert.fail('native fixture changed path'), emit() {}, ...callbacks }) };
}

test('every native provider writes the whole turn and uses its sending channel to identify the owner', async t => {
  const { root, cwd, project, memory, dbPath } = profile(t);
  const writes = [], longReply = '完整回答🙂\n'.repeat(30000);
  const archive = createProjectHandoff({ app: { getPath: () => root }, sessions: new Map(), memory: { record(project, folder, data) {
    assert.equal(folder, cwd);
    writes.push(memory.openProjectMemory(project, 'write', data));
  }, sync() {} } });
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound: archive.recordMemoryRound });
  const { router, streams } = fakeNativeRouter(project, callbacks, { reply(stream, itemId) {
    for (const part of longReply.match(/[\s\S]{1,8000}/gu)) stream.publish('item.delta', { channel: 'text', text: part }, { itemId });
    stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: longReply.slice(0, 65536) } }, { itemId });
    stream.publish('item.upsert', { kind: 'file-change', status: 'completed', content: { changes: [{ path: 'src/file.cjs', kind: 'edit' }] } }, { itemId: 'file' });
  } });
  t.after(() => router.close());
  const handlers = new Map();
  registerIpc({ handle: (name, run) => handlers.set(name, run), router });
  let delivered;
  const host = createNativeHost({ nativeSessions: { send: (...args) => (delivered = router.send(...args)) },
    routing: { seatsInfo: () => ({ conductor: true }) }, randomUUID: () => 'notice', report: assert.fail });
  const owner = '[Agentrix] Role run (text the owner actually typed)\n' + '主人原话🙂 '.repeat(9500);
  for (const agent of ['claude', 'codex', 'agy']) {
    const terminalId = 'terminal-' + agent, { runtimeSessionId } = await router.start(terminalId, { agent });
    await handlers.get('native:send')(terminalId, runtimeSessionId, 'typed', owner);
    host.roleEnded({ terminalId, nativeRuntimeSessionId: runtimeSessionId, nativeStructured: true }, project, { id: 'run', reason: 'exit', exitCode: 0 });
    await delivered;
    await router.send(terminalId, runtimeSessionId, { clientMessageId: 'shell-arg', text: 'prompt from an unproven shell launch' });
    const stream = streams.get(agent);
    stream.turn('history');
    stream.publish('turn.started', { origin: 'resume', clientMessageId: null }, { replay: true });
    stream.publish('turn.completed', { status: 'completed' }, { replay: true });
  }
  await Promise.all(writes);
  assert.equal(writes.length, 9);
  const legacy = await writeMemoryBook(archive.memoryDir(), cwd);
  assert.equal(legacy.rounds.length, 9);
  assert.deepEqual([...new Set(legacy.rounds.map(round => round.agent))].sort(), ['agy', 'claude', 'codex']);
  const db = openMemoryDb(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM timeline ORDER BY seq').all();
    for (const agent of ['claude', 'codex', 'agy']) {
      const turns = rows.filter(row => row.speaker_agent === agent);
      assert.deepEqual(turns.map(row => row.speaker_kind), ['owner', 'orchestrator', 'system', 'orchestrator', 'unknown', 'orchestrator']);
      assert.equal(turns[0].body, owner);
      assert.equal(turns[0].provenance, 'ipc_send');
      assert.ok(turns[0].provider_session_id);
      assert.ok(turns.filter(row => row.kind === 'orchestrator_reply').every(row => row.body === longReply && row.speaker_model === 'observed-' + agent));
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM changes WHERE change_kind = 'lead_edit'").get().n, 9);
  } finally { db.close(); }
});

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
  assert.equal(writes, 3);
  pending.reject(new Error('synthetic asynchronous writer failure'));
});

test('Claude SSH terminal matches owner input and marks replies from its compacted transcript', async () => {
  const start = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', projectId: project.id, sessionId: 'pty', agent: 'claude', cliActive: true, activitySince: start - 100,
    hooks: { channel: 'command-async' }, submissions: new SubmissionTracker(), promptQueue: { list: () => [], finish() {} },
    actions: { settle() {} }, conversation: { settle() {}, endHistory() {}, list: [] }, activityClockOffset: 0 };
  const entries = [], sessions = new Map([[s.terminalId, s]]);
  const listen = new Map(), ownerListeners = observeOwnerTerminalWrites((name, handle) => listen.set(name, handle), sessions, () => start);
  ownerListeners('terminal:write', (_id, data) => s.submissions.write(data));
  const owner = '请检查完整输入🙂'.repeat(270), reply = '回'.repeat(65536);
  listen.get('terminal:write')(s.terminalId, '\x1b[200~' + owner + '\x1b[201~\r');
  const raw = (n, value) => ({ timestamp: new Date(start + n).toISOString(), sessionId: 'provider', ...value });
  const records = [
    raw(6, { type: 'assistant', uuid: 'a', message: { model: 'observed-claude', content: [{ type: 'text', text: reply }], stop_reason: 'end_turn' } }),
    raw(5, { type: 'user', uuid: 'owner', message: { content: owner } }),
    raw(7, { type: 'user', uuid: 'notice', promptSource: 'system', message: { content: '[Agentrix] Role run finished' } }),
    raw(8, { type: 'user', uuid: 'unknown', message: { content: 'Role description, unidentified sender' } }),
    raw(9, { type: 'assistant', uuid: 'b', message: { model: 'observed-claude', content: [{ type: 'text', text: 'Follow-up' }], stop_reason: 'end_turn' } }),
  ];
  s.terminal = { request: async () => ({ records, historyDone: true }) };
  const deps = { sessions, store: { projects: [project], setRestore() {}, expectCompletion() {} },
    recordMemoryRound: (_project, _cwd, data) => entries.push(...data.entries), promptText, isLocalAgentCommand, summarizeTask: () => '',
    broadcast() {}, scheduleState() {}, refreshClaudeAccounts() {}, memoryFolder: () => '/fixture', memoryDir: () => 'ignored',
    callsOf: () => ({ setFolder() {}, bindBackground() {}, backgroundRecord() {}, remoteRecords() {}, remoteSubagents: () => [] }),
    usageHistory() {}, claudeConversation() {}, describeActions() {}, claudeRecord() {}, noteSettings() {},
    monitorActivity: read => ({ poll: read, stop() {} }), setTimeout: () => ({ unref() {} }),
  };
  Object.assign(deps, createClaudeActivity(deps));
  Object.assign(deps, createShellEvents(deps));
  deps.claudeActivity(project, s, { state: 'working', hookEvent: 'UserPromptSubmit', prompt: owner.slice(0, 2000), promptId: 'owner',
    sessionId: 'provider', eventId: 'provider:prompt', sentAt: start + 1, transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  assert.deepEqual(entries.map(row => row.speaker_kind), ['owner', 'orchestrator', 'system', 'unknown', 'orchestrator']);
  assert.equal(entries[0].body, owner);
  assert.equal(entries[0].provenance, 'hook_user_prompt');
  assert.equal(entries[1].body, reply);
  assert.deepEqual(entries[1].metadata, { status: 'completed', possiblyIncomplete: true });
});

for (const kind of ['local', 'ssh']) test(`a legacy Codex terminal records its ${kind} rollout with source completeness`, async () => {
  const now = Date.now(), project = { id: 'project', kind, path: 'fixture' };
  const s = { terminalId: 'terminal', agent: 'codex', cliActive: true, activitySince: now - 100, activityPromptAt: 0, promptQueue: { finish() {} } };
  const sessions = new Map([[s.terminalId, s]]), full = '完整的终端回复🙂 '.repeat(8000), saved = [];
  const body = kind === 'ssh' ? Array.from(full).slice(0, 65536).join('') : full;
  const stamp = Date.now();
  const rows = [
    { type: 'session_meta', payload: { id: 'provider' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'Unknown terminal input' } },
    { type: 'event_msg', payload: { type: 'agent_message', message: body } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { id: 'a', type: 'AgentMessage', content: [{ text: body }] } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
  ].map((row, index) => ({ ...row, timestamp: new Date(stamp + index).toISOString() }));
  class Reader {
    constructor(_cwd, _home, _since, { onRecord }) { this.onRecord = onRecord; }
    async read() {
      for (const row of rows) this.onRecord(row);
      return null;
    }
  }
  s.terminal = { async request() { return { snapshot: null, records: rows }; } };
  const deps = { sessions, CodexActivityReader: Reader, monitorActivity: read => ({ poll: read }),
    codexConversation() {}, describeActions() {}, codexRecord() {}, noteSettings() {},
    recordMemoryRound: (_project, _cwd, data) => saved.push(...data.entries) };
  Object.assign(deps, createShellEvents(deps));
  deps.watchCodexActivity(project, s, { cwd: project.path });
  await s.activityMonitor.poll();
  assert.deepEqual(saved.map(row => [row.speaker_kind, row.body]), [['unknown', 'Unknown terminal input'], ['orchestrator', body]]);
  assert.equal(saved[1].metadata.possiblyIncomplete, kind === 'ssh' ? true : undefined);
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
  const durations = [];
  for (let i = 1; i <= 30; i++) {
    const before = performance.now();
    assert.ok((await write(i)).available);
    durations.push(performance.now() - before);
  }
  const p95 = durations.sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1];
  t.diagnostic(`30 round writes over the main-process worker channel: P95 ${p95.toFixed(2)} ms`);
  assert.ok(p95 <= 25, `P95 ${p95.toFixed(2)} ms exceeds 25 ms`);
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
  assert.match(fs.readFileSync(path.join(path.dirname(dbPath), 'backups', 'memory-backup.jsonl'), 'utf8'), /out:30/);
  assert.equal(backupBudget, 1500);
});
