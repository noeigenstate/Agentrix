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
const { createClaudeActivity } = require('../electron/features/terminal-events/claude-activity.cjs');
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

test('every native provider writes the whole turn and uses its sending channel to identify the owner', async t => {
  const { root, cwd, project, memory, dbPath } = profile(t);
  const writes = [], sessions = new Map(), longReply = '完整回答🙂\n'.repeat(30000);
  const archive = createProjectHandoff({ app: { getPath: () => root }, sessions, memory: { record(project, folder, data) {
    assert.equal(fs.realpathSync.native(folder), fs.realpathSync.native(cwd));
    writes.push(memory.openProjectMemory(project, 'write', data));
  }, sync() {} } });
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound: archive.recordMemoryRound });
  const { router, streams } = fakeNativeRouter(project, callbacks, { memorySeat: 'orchestrator', reply(stream, itemId) {
    for (const part of longReply.match(/[\s\S]{1,8000}/gu)) stream.publish('item.delta', { channel: 'text', text: part }, { itemId });
    stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: longReply.slice(0, 65536) } }, { itemId });
    stream.publish('item.upsert', { kind: 'file-change', status: 'completed', content: { changes: [{ path: 'src/file.cjs', kind: 'edit' }] } }, { itemId: 'file' });
  } });
  t.after(() => router.close());
  const handlers = new Map();
  registerIpc({ handle: (name, run) => handlers.set(name, run), router });
  const host = createNativeHost({ sessions, nativeSessions: { send: router.send },
    routing: { seatsInfo: () => ({ conductor: true }) }, randomUUID: () => 'notice', report: assert.fail });
  const owner = '[Agentrix] Role run (text the owner actually typed)\n' + '主人原话🙂 '.repeat(9500);
  for (const agent of ['claude', 'codex', 'agy']) {
    const terminalId = 'terminal-' + agent, { runtimeSessionId } = await router.start(terminalId, { agent });
    await handlers.get('native:send')(terminalId, runtimeSessionId, 'typed', owner);
    const session = { terminalId, nativeRuntimeSessionId: runtimeSessionId, nativeStructured: true };
    sessions.set(terminalId, session);
    await host.roleEnded(session, project, { id: 'run', reason: 'exit', exitCode: 0 });
    await router.send(terminalId, runtimeSessionId, { clientMessageId: 'shell-arg', text: 'prompt from an unproven shell launch' });
    const stream = streams.get(agent);
    stream.turn('history');
    stream.publish('turn.started', { origin: 'resume', clientMessageId: null }, { replay: true });
    stream.publish('turn.completed', { status: 'completed' }, { replay: true });
  }
  await Promise.all(writes);
  assert.equal(writes.length, 24);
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
      assert.equal(turns[4].kind, 'session_input');
      assert.ok(turns.filter(row => ['owner', 'unknown'].includes(row.speaker_kind)).every(row => row.id.startsWith(`native-in:${agent}:`)));
      assert.ok(turns.filter(row => row.kind === 'orchestrator_reply').every(row => row.body === longReply && row.speaker_model === 'observed-' + agent));
      assert.ok(turns.filter(row => row.kind === 'orchestrator_reply').every(row => row.speaker_seat === 'orchestrator'));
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
    callsOf: () => ({ setFolder() {}, bindBackground() {}, backgroundRecord() {}, remoteRecords() {}, remoteSubagents: () => [], stopSubagents() {} }),
    usageHistory() {}, claudeConversation() {}, describeActions() {}, claudeRecord() {}, noteSettings() {},
    monitorActivity: read => ({ poll: read, stop() {} }), setTimeout: () => ({ unref() {} }), ...extra,
  };
  Object.assign(deps, createClaudeActivity(deps));
  Object.assign(deps, createShellEvents(deps));
  return { deps, entries };
}

test('Claude triage input source preserves unproven inputs and recognizes CLI notices', async () => {
  const at = 1700000000000, project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {}, conversation: { endHistory() {} } };
  const bodies = ['Ordinary restored input', 'Sent by an SDK of unknown ownership', '[Request interrupted by user for tool use]',
    '<task-notification>Finished</task-notification>', '继续', 'Check whether the CI run has changed',
    '<task-notification>Owner submitted this literally</task-notification>'];
  s.memoryOwnerSubmissions = [{ text: bodies.at(-1), at: at + 6 }];
  const records = bodies.map((body, index) => ({ type: 'user', uuid: `row-${index}`, sessionId: 'provider',
    timestamp: new Date(at + index).toISOString(), message: { content: body },
    ...(index === 1 && { promptSource: 'sdk' }), ...(index === 4 && { turnOrigin: 'automatic' }),
    ...(index === 5 && { promptSource: 'sdk', humanTurn: false }) }));
  s.terminal = { request: async () => ({ records, historyDone: true }) };
  const { deps, entries } = claudeMemoryFixture(project, s);
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  assert.deepEqual(entries.map(row => [row.kind, row.speaker_kind, row.body]), bodies.map((body, index) => (
    index < 2 ? ['session_input', 'unknown', body] : index === 6 ? ['owner_ask', 'owner', body] : ['system_notice', 'system', body]
  )));
  // Only structured provenance names an internal input; a CLI notice stays an ordinary system notice.
  assert.deepEqual(entries.map(row => row.metadata.internalKind),
    [undefined, undefined, undefined, undefined, 'auto_continue', 'scheduled_queue', undefined]);
});

test('a scheduled self-check keeps its input and marks only its no-change answer, never an owner turn with the same words', async () => {
  const at = 1700000000000, project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {}, conversation: { endHistory() {} } };
  const row = (index, value) => ({ uuid: `row-${index}`, sessionId: 'provider', timestamp: new Date(at + index).toISOString(), ...value });
  const answer = (index, content, stop = 'end_turn') => row(index, { type: 'assistant', message: { model: 'observed', content, stop_reason: stop } });
  const scheduled = { promptSource: 'system', turnOrigin: 'scheduled' };
  const edit = { type: 'tool_use', id: 'edit', name: 'Edit', input: { file_path: 'a.txt' } };
  const records = [
    row(0, { type: 'user', ...scheduled, message: { content: 'Check CI' } }), answer(1, 'CI 仍在运行，无变化。'),
    row(2, { type: 'user', isMeta: true, ...scheduled, message: { content: 'Check CI' } }), answer(3, 'No changes.'),
    row(4, { type: 'user', ...scheduled, message: { content: 'Check CI' } }), answer(5, [edit], 'tool_use'), answer(6, 'No changes.'),
    row(7, { type: 'user', message: { content: 'Is anything new?' } }), answer(8, 'No changes.'),
    row(9, { type: 'user', message: { content: '[Agentrix] CI watch finished' } }), answer(10, 'No changes.'),
  ];
  s.terminal = { request: async () => ({ records, historyDone: true }) };
  const { deps, entries } = claudeMemoryFixture(project, s, {
    terminalRolePrompt: (_s, _session, body, proofAt) => body.startsWith('[Agentrix] ') && { id: 'ci-proof', at: proofAt },
  });
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  assert.deepEqual(entries.map(entry => [entry.kind, entry.body, entry.metadata.internalKind ?? entry.metadata.internalTurn,
    entry.metadata.suppressedNoChange]), [
    ['system_notice', 'Check CI', 'scheduled_queue', undefined], ['orchestrator_reply', 'CI 仍在运行，无变化。', 'scheduled_queue', true],
    ['orchestrator_reply', 'No changes.', 'scheduled_queue', true],
    ['system_notice', 'Check CI', 'scheduled_queue', undefined], ['orchestrator_reply', 'No changes.', 'scheduled_queue', undefined],
    ['session_input', 'Is anything new?', undefined, undefined], ['orchestrator_reply', 'No changes.', undefined, undefined],
    // The lead's answer to a CI wake-up is its report to the owner and stays.
    ['system_notice', '[Agentrix] CI watch finished', 'ci_watch', undefined], ['orchestrator_reply', 'No changes.', undefined, undefined],
  ]);
});

test('a slash command Claude Code ran leaves no record tags in the project record and never becomes the owner', async () => {
  const at = 1700000000000, project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {}, conversation: { endHistory() {} } };
  const ran = (name, args) => `<command-name>/${name}</command-name>\n            <command-message>${name}</command-message>\n            <command-args>${args}</command-args>`;
  const user = (index, content, extra = {}) => ({ type: 'user', uuid: `row-${index}`, sessionId: 'provider', timestamp: new Date(at + index).toISOString(), message: { content }, ...extra });
  // Agentrix typed the routing switch into the terminal, so the write tracker holds it as a sent line.
  s.memoryOwnerSubmissions = [{ text: '/effort high', at }, { text: '/synthetic-review the parser', at: at + 6 }];
  const records = [
    user(0, '<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>', { isMeta: true }),
    user(1, ran('effort', 'high')), user(2, '<local-command-stdout>Set effort level to high (this session only)</local-command-stdout>'),
    user(3, 'Synthetic scheduled self-check.', { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled' }),
    user(4, '<local-command-stderr>Synthetic local error.</local-command-stderr>'),
    user(6, ran('synthetic-review', 'the parser')),
  ];
  s.terminal = { request: async () => ({ records, historyDone: true }) };
  const { deps, entries } = claudeMemoryFixture(project, s);
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  assert.deepEqual(entries.map(row => [row.kind, row.speaker_kind, row.body]), [['owner_ask', 'owner', '/synthetic-review the parser']],
    'a local command and its output are not input; a command that runs the model is kept as typed');
});

function claudePromptSession(terminalId, at, records) {
  return { terminalId, sessionId: 'pty', agent: 'claude', cliActive: true, activitySince: at,
    promptQueue: { list: () => [], finish() {} }, conversation: { settle() {}, endHistory() {}, list: [] }, actions: { settle() {} },
    terminal: { request: async () => ({ records: records(), historyDone: true }) }, hooks: { channel: 'http' } };
}

function claudePromptEvent(at, text, id, promptId) {
  return { state: 'working', hookEvent: 'UserPromptSubmit', sessionId: 'provider', eventId: `provider:${id}`, promptId,
    sentAt: at, prompt: text, transcriptPath: '/fixture/provider.jsonl' };
}

test('Claude persists prompt receipts before the transcript and attaches each receipt once', async () => {
  const at = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' }, text = 'Repeat this prompt';
  let records = [];
  const s = claudePromptSession('terminal', at - 1, () => records);
  const { deps, entries } = claudeMemoryFixture(project, s);
  const first = claudePromptEvent(at, text, 'one', 'one'), second = claudePromptEvent(at + 1, text, 'two', 'two');
  s.memoryOwnerSubmissions = [{ text, at }, { text, at: at + 1 }];
  deps.claudeActivity(project, s, first);
  deps.claudeActivity(project, s, first);
  deps.claudeActivity(project, s, second);
  await Promise.resolve();
  assert.deepEqual(entries.map(row => [row.kind, row.speaker_kind, row.body]), [
    ['owner_ask', 'owner', text], ['owner_ask', 'owner', text],
  ]);
  const receipts = entries.map(row => row.id);
  assert.notEqual(receipts[0], receipts[1]);
  records = ['one', 'two'].map((uuid, index) => ({ type: 'user', uuid, sessionId: 'provider',
    timestamp: new Date(at + 5 + index).toISOString(), message: { content: text } }));
  await s.activityMonitor.poll();
  await s.activityMonitor.poll();
  assert.deepEqual(entries.slice(2).map(row => [row.provisional_id, row.kind, row.body]), receipts.map(id => [id, 'owner_ask', text]));
});

for (const speaker of ['owner', 'system']) test(`Claude restart reconciles a persisted prompt receipt with ${speaker} evidence`, async t => {
  const { root, project, cwd, memory, dbPath } = profile(t);
  const at = Date.now(), file = path.join(root, 'provider.jsonl'), body = 'Recover this accepted input after restart';
  const writes = [], dispatched = [];
  let records = [];
  class Tail {
    constructor(filename) { this.filename = filename; }
    async read(visit) { records.forEach(visit); }
  }
  function open(s) {
    const { recordMemoryRound } = createProjectHandoff({ app: { getPath: () => root }, memory: {
      record: (target, folder, data) => writes.push(memory.openProjectMemory(target, 'write', data, folder)),
    } });
    const { deps } = claudeMemoryFixture(project, s, { recordMemoryRound, TranscriptTail: Tail, claudeConfigDir: () => root, prepareReading() {} });
    const write = deps.recordMemoryRound;
    deps.recordMemoryRound = (...args) => dispatched.push(write(...args));
    return deps;
  }
  async function drain() {
    await Promise.all(dispatched.splice(0));
    assert.ok((await Promise.all(writes.splice(0))).every(result => result.available));
  }
  const first = claudePromptSession('terminal', at - 1, () => records);
  if (speaker === 'owner') first.memoryOwnerSubmissions = [{ text: body, at }];
  open(first).claudeActivity(project, first, { ...claudePromptEvent(at, body, 'event'), transcriptPath: file });
  await drain();
  let db = openMemoryDb(dbPath, { readOnly: true });
  const receipt = db.prepare('SELECT id, body, speaker_kind FROM timeline').get();
  db.close();
  assert.equal(receipt.body, body);
  assert.equal(receipt.speaker_kind, speaker === 'owner' ? 'owner' : 'unknown');
  records = [{ type: 'user', uuid: 'durable-input', sessionId: 'provider', timestamp: new Date(at + 5).toISOString(),
    message: { content: body }, ...(speaker === 'system' && { turnOrigin: 'automatic' }) }];
  for (let restart = 0; restart < 2; restart++) {
    const resumed = claudePromptSession('terminal', at + 10000, () => records);
    open(resumed).followClaude(project, resumed, { sessionId: 'provider', transcriptPath: file });
    await resumed.activityMonitor.poll();
    await drain();
  }
  db = openMemoryDb(dbPath, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT id,kind,speaker_kind,body FROM timeline').all().map(row => ({ ...row })), [
      { id: 'terminal-in:claude:provider:durable-input', kind: speaker === 'owner' ? 'owner_ask' : 'system_notice', speaker_kind: speaker, body },
    ]);
    assert.equal(db.prepare('SELECT timeline_id FROM timeline_aliases WHERE id = ?').get(receipt.id).timeline_id, 'terminal-in:claude:provider:durable-input');
  } finally { db.close(); }
});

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

test('a cold Claude transcript pairs delayed enqueue echoes and preserves a restore notice through another restart', async t => {
  const scope = profile(t), at = Date.now() - 60000;
  const continuation = '\u7ee7\u7eed', body = 'Continue the queued work';
  const row = (offset, data) => ({ ...data, sessionId: 'provider', timestamp: new Date(at + offset).toISOString() });
  let records = [];
  const { file, open, drain } = persistedClaude(scope, () => records);
  const live = open('terminal', at - 1);
  live.s.memoryRestoringPrompt = { sessionId: 'provider', at };
  live.deps.claudeActivity(scope.project, live.s, { ...claudePromptEvent(at, continuation, 'restore-event'), transcriptPath: file });
  await drain();
  records = [row(46, { type: 'user', uuid: 'restored-input', message: { content: continuation } })];
  for (const [index, gap] of [145, 163].entries()) {
    const time = 1000 + index * 27000;
    records.push(row(time, { type: 'attachment', uuid: 'attachment-' + index,
      attachment: { type: 'queued_command', prompt: body, source_uuid: 'command-' + index, delivery_id: 'delivery-' + index } }));
    records.push(row(time + gap, { type: 'queue-operation', operation: 'enqueue', uuid: 'enqueue-' + index, content: body }));
  }
  for (let pass = 0; pass < 2; pass++) {
    const resumed = open('terminal', at + 60000);
    resumed.deps.followClaude(scope.project, resumed.s, { sessionId: 'provider', transcriptPath: file });
    await resumed.s.activityMonitor.poll();
    await drain();
  }
  using db = openMemoryDb(scope.dbPath, { readOnly: true });
  assert.deepEqual(db.prepare('SELECT kind,body FROM timeline ORDER BY occurred_at').all().map(Object.values),
    [['system_notice', continuation], ['session_input', body], ['session_input', body]]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM timeline_aliases').get().n, 3);
});

test('a terminal role notice writes one system row in both receipt orders, and the owner can quote it independently', async t => {
  const scope = profile(t), at = Date.now(), text = '[Agentrix] Role run fixture has ended (exit, exit 0).';
  let records = [];
  const harness = persistedClaude(scope, () => records);
  for (const [index, transcriptFirst] of [false, true].entries()) {
    const time = at + index * 100, proof = { id: `system-proof-${index}`, at: time - 5 }, record = `entry-${index}`, hook = `hook-${index}`;
    const { s, deps } = harness.open('terminal', time - 1);
    deps.terminalRolePrompt = (_s, _thread, body, _at, channel, key) => body === text && key === (channel === 'record' ? record : hook) && proof;
    const row = { type: 'user', uuid: record, sessionId: 'provider', timestamp: new Date(time).toISOString(), message: { content: text } };
    const submit = () => deps.claudeActivity(scope.project, s, { ...claudePromptEvent(time, text, hook, hook), transcriptPath: harness.file });
    records = [];
    deps.followClaude(scope.project, s, { sessionId: 'provider', transcriptPath: harness.file });
    if (!transcriptFirst) submit();
    records = [row];
    await s.activityMonitor.poll();
    if (transcriptFirst) submit();
    await harness.drain();
  }
  const { s, deps } = harness.open('terminal', at + 199);
  s.memoryOwnerSubmissions = [{ text, at: at + 200 }];
  deps.claudeActivity(scope.project, s, { ...claudePromptEvent(at + 200, text, 'owner', 'owner'), transcriptPath: harness.file });
  await harness.drain();
  const db = openMemoryDb(scope.dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT kind, speaker_kind, body FROM timeline ORDER BY seq').all().map(row => Object.values(row));
    assert.deepEqual(rows, [['system_notice', 'system', text], ['system_notice', 'system', text], ['owner_ask', 'owner', text]]);
  } finally { db.close(); }
});

test('Claude remembers each queued input once from arrival through completion and restart in either transcript order', async t => {
  const scope = profile(t), { project, dbPath } = scope;
  const at = Date.now() - 60000, body = 'Continue the queued work';
  let records = [];
  const { file, open, drain } = persistedClaude(scope, () => records);
  function check(expected) {
    const db = openMemoryDb(dbPath, { readOnly: true });
    try {
      const reader = createMemoryReader(db);
      const items = reader.search({ query: body, kinds: ['timeline'] }).items;
      assert.deepEqual(items.map(row => row.entity_id).sort(), expected.map(row => row.id).sort());
      for (const { id, speaker, aliases } of expected) {
        const entry = entity_id => reader.getEntry({ entity_type: 'timeline', entity_id })?.data;
        assert.equal(entry(id).speaker_kind, speaker);
        for (const alias of aliases) assert.equal(entry(alias)?.id, id);
      }
    } finally { db.close(); }
  }
  const live = open('first-terminal', at - 1), expected = [], transcript = [];
  for (const [index, speaker] of ['unknown', 'owner'].entries()) {
    const sentAt = at + index * 27000, commandUuid = 'command-' + index, deliveryId = 'delivery-' + index;
    const row = (offset, data) => ({ ...data, sessionId: 'provider', timestamp: new Date(sentAt + offset).toISOString() });
    const attachment = row(index ? 70 : 10, { type: 'attachment', uuid: 'attachment-' + index,
      attachment: { type: 'queued_command', prompt: body, source_uuid: commandUuid, delivery_id: deliveryId } });
    const enqueue = row(index ? 10 : 65, { type: 'queue-operation', operation: 'enqueue', uuid: 'enqueue-' + index, content: body });
    const remove = row(80, { type: 'queue-operation', operation: 'remove', reason: 'absorbed_mid_turn', commandUuid, deliveryId, content: body });
    const reply = row(90, { type: 'assistant', uuid: 'reply-' + index, message: { content: 'Done', stop_reason: 'end_turn' } });
    records = [];
    if (speaker === 'owner') live.s.memoryOwnerSubmissions = [{ text: body, at: sentAt }];
    live.deps.claudeActivity(project, live.s, { ...claudePromptEvent(sentAt, body, 'hook-' + index), transcriptPath: file });
    await drain();
    const receipt = inputReceiptId('claude-terminal', 'provider', 'provider:hook-' + index);
    check([...expected, { id: receipt, speaker, aliases: [] }]);
    records = index ? [enqueue, attachment, remove, reply] : [attachment, enqueue, remove, reply];
    await live.s.activityMonitor.poll();
    await drain();
    expected.push({ id: 'terminal-in:claude:provider:attachment-' + index, speaker,
      aliases: [receipt, 'terminal-in:claude:provider:enqueue-' + index] });
    check(expected);
    transcript.push(...records);
  }
  records = transcript;
  const restarted = open('first-terminal', at + 60000);
  restarted.deps.followClaude(project, restarted.s, { sessionId: 'provider', transcriptPath: file });
  await restarted.s.activityMonitor.poll();
  await drain();
  check(expected);
  records = transcript.filter(record => record.type !== 'assistant');
  const reopened = open('another-terminal', at + 60000);
  reopened.deps.followClaude(project, reopened.s, { sessionId: 'provider', transcriptPath: file });
  await reopened.s.activityMonitor.poll();
  await drain();
  check(expected);
});

for (const speaker of ['unknown', 'owner']) test(`a Claude ${speaker} queue receipt survives when restart reads only the delivery`, async t => {
  const scope = profile(t), { project, dbPath } = scope;
  const body = 'A queued input whose delivery arrives after restart', at = Date.now() - 60000;
  const commandUuid = 'command-after-restart', deliveryId = 'delivery-after-restart';
  const identity = speaker === 'owner' ? { commandUuid, deliveryId } : {};
  const record = (offset, value) => ({ ...value, sessionId: 'provider', timestamp: new Date(at + offset).toISOString() });
  let records = [record(5, { type: 'queue-operation', operation: 'enqueue', uuid: 'queued', content: body, ...identity })];
  const { file, open, drain } = persistedClaude(scope, () => records), first = open('first', at - 1);
  if (speaker === 'owner') first.s.memoryOwnerSubmissions = [{ text: body, at }];
  first.deps.claudeActivity(project, first.s, { ...claudePromptEvent(at, body, 'hook'), transcriptPath: file });
  await first.s.activityMonitor.poll();
  await drain();
  records = [record(speaker === 'owner' ? 27000 : 60, { type: 'attachment', uuid: 'delivered',
    attachment: { type: 'queued_command', prompt: body, source_uuid: commandUuid, delivery_id: deliveryId } })];
  const restored = open('restored', at + 60000);
  restored.deps.followClaude(project, restored.s, { sessionId: 'provider', transcriptPath: file });
  await restored.s.activityMonitor.poll();
  await drain();
  const db = openMemoryDb(dbPath, { readOnly: true });
  try {
    const reader = createMemoryReader(db), id = 'terminal-in:claude:provider:delivered';
    assert.deepEqual(reader.search({ query: body }).items.map(row => row.entity_id), [id]);
    const entry = entity_id => reader.getEntry({ entity_type: 'timeline', entity_id }).data;
    assert.equal(entry('terminal-in:claude:provider:queued').id, id);
    assert.equal(entry(inputReceiptId('claude-terminal', 'provider', 'provider:hook')).id, id);
    assert.equal(entry(id).speaker_kind, speaker);
  } finally { db.close(); }
});

test('a Claude prompt hook when a long-queued input is delivered leaves one input', async t => {
  const scope = profile(t), { project, dbPath } = scope;
  const body = 'Deliver this after the current work', at = Date.now() - 60000;
  const record = (offset, value) => ({ ...value, sessionId: 'provider', timestamp: new Date(at + offset).toISOString() });
  let records = [record(0, { type: 'queue-operation', operation: 'enqueue', uuid: 'queued', content: body })];
  const { file, open, drain } = persistedClaude(scope, () => records), { deps, s } = open('terminal', at - 1);
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: file });
  await s.activityMonitor.poll();
  await drain();
  deps.claudeActivity(project, s, { ...claudePromptEvent(at + 27000, body, 'late-hook'), transcriptPath: file });
  records = [record(27050, { type: 'attachment', uuid: 'delivered', attachment: { type: 'queued_command', prompt: body } })];
  await s.activityMonitor.poll();
  await drain();
  const db = openMemoryDb(dbPath, { readOnly: true });
  try {
    const read = createMemoryReader(db), id = 'terminal-in:claude:provider:delivered';
    assert.deepEqual(read.search({ query: body }).items.map(row => row.entity_id), [id]);
    assert.equal(read.getEntry({ entity_type: 'timeline', entity_id: 'terminal-in:claude:provider:queued' }).data.id, id);
  } finally { db.close(); }
});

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

test('Claude restoration writes stable transcript identity before the shell reports its agent', async t => {
  const { root, project, cwd, memory, dbPath } = profile(t);
  const writes = [];
  const work = path.join(cwd, 'subfolder'), file = path.join(root, 'provider.jsonl');
  fs.mkdirSync(work);
  const actualCwd = fs.realpathSync.native(work), at = Date.now() - 60000;
  const transcript = [
    { type: 'user', uuid: 'prompt', message: { content: 'Historical prompt' } },
    { type: 'user', uuid: 'automatic', turnOrigin: 'automatic', message: { content: '继续' } },
    { type: 'user', uuid: 'notice', message: { content: '<task-notification>internal</task-notification>' } },
    { type: 'assistant', uuid: 'reply', message: { model: 'observed-model', content: 'Historical reply', stop_reason: 'end_turn' } },
  ];
  fs.writeFileSync(file, transcript.map((value, index) => JSON.stringify({ ...value, sessionId: 'provider', timestamp: new Date(at + index) })).join('\n') + '\n');
  const restore = async () => {
    const s = { terminalId: 'terminal', claudeResumeId: 'provider', actions: { reset() {} },
      conversation: { beginHistory() {}, endHistory() {}, reset() {} }, promptQueue: {} };
    const store = { projects: [project], findTerminal: () => ({ record: { restore: { cwd: actualCwd } } }), setRestore() {} };
    const { deps, entries } = claudeMemoryFixture(project, s, { store, TranscriptTail, claudeConfigDir: () => root,
      findClaudeSession: async () => file, prepareReading() {}, callsOf: () => ({ setFolder() {}, bindBackground() {}, backgroundRecord() {} }) });
    const record = deps.recordMemoryRound;
    deps.recordMemoryRound = (target, folder, data) => {
      record(target, folder, data);
      writes.push(memory.openProjectMemory(target, 'write', data, folder));
    };
    assert.equal(await deps.followClaudeSession(project, s, 'provider'), true);
    return entries;
  };
  const first = await restore();
  assert.deepEqual(await restore(), first);
  assert.ok(first.every(row => row.id.includes(':claude:provider:') && row.speaker_agent === 'claude' && row.cwd === actualCwd));
  assert.deepEqual(first.map(row => [row.speaker_kind, row.body]), [
    ['unknown', 'Historical prompt'], ['system', '继续'], ['system', '<task-notification>internal</task-notification>'],
    ['orchestrator', 'Historical reply'],
  ]);
  const reply = first.find(row => row.kind === 'orchestrator_reply');
  assert.equal(reply.id, 'terminal:claude:provider:prompt:reply', 'keep the transcript’s existing turn key when repairing its provider');
  assert.equal(reply.occurred_at, at + 3);
  assert.equal(reply.speaker_model, 'observed-model');
  assert.equal(reply.metadata.terminalId, 'terminal');
  assert.ok((await Promise.all(writes)).every(write => write.available));
  const db = openMemoryDb(dbPath, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM timeline').get().n, first.length); }
  finally { db.close(); }
});

test('Claude remembers two different replies with the same transcript timestamp', async () => {
  const at = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {}, conversation: { endHistory() {} } };
  const records = ['First', 'Second'].flatMap((body, index) => [
    { type: 'user', uuid: 'prompt-' + index, message: { content: body + ' prompt' } },
    { type: 'assistant', uuid: 'reply-' + index, message: { content: body + ' reply', stop_reason: 'end_turn' } },
  ]).map(row => ({ ...row, timestamp: new Date(at).toISOString(), sessionId: 'provider' }));
  s.terminal = { request: async () => ({ records, historyDone: true }) };
  const { deps, entries } = claudeMemoryFixture(project, s);
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  await s.activityMonitor.poll();
  assert.deepEqual(entries.filter(row => row.kind === 'orchestrator_reply').map(row => row.body), ['First reply', 'Second reply']);
});

for (const speaker of ['owner', 'unknown']) test(`Claude queue receipts record each identical ${speaker} input before dequeue and only once`, async t => {
  const at = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const text = speaker === 'owner' ? '<task-notification>Intentional literal input</task-notification>' : 'check the next file';
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {},
    conversation: { endHistory() {} }, memoryOwnerSubmissions: speaker === 'owner' ? [{ text, at }, { text, at: at + 2 }] : [] };
  let rows = [];
  s.terminal = { request: async () => ({ records: rows, historyDone: true }) };
  const db = openMemoryDb(':memory:'), write = createMemoryWriter(db), reader = createMemoryReader(db);
  t.after(() => db.close());
  const { deps } = claudeMemoryFixture(project, s, { recordMemoryRound: (_project, _cwd, { entries }) => {
    for (const entry of entries) write.appendTimeline(entry);
  } });
  const inputs = db.prepare("SELECT id,speaker_kind,body,occurred_at FROM timeline WHERE kind IN ('owner_ask','session_input') ORDER BY seq");
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  const row = (offset, value) => ({ ...value, timestamp: new Date(at + offset).toISOString(), sessionId: 'provider' });
  rows = [
    row(1, { type: 'queue-operation', operation: 'enqueue', uuid: 'queue-first', content: text }),
    row(3, { type: 'queue-operation', operation: 'enqueue', uuid: 'queue-second', content: text }),
  ];
  await s.activityMonitor.poll();
  assert.deepEqual(inputs.all().map(entry => [entry.speaker_kind, entry.body, entry.occurred_at]), [
    [speaker, text, at + 1], [speaker, text, at + 3],
  ]);
  rows = [
    row(4, { type: 'attachment', uuid: 'dequeued-first', attachment: { type: 'queued_command', prompt: text } }),
    row(4, { type: 'user', uuid: 'echo-first', promptSource: 'queued', message: { content: text } }),
    row(5, { type: 'assistant', uuid: 'reply-first', message: { content: 'First reply', stop_reason: 'end_turn' } }),
    row(6, { type: 'attachment', uuid: 'dequeued-second', attachment: { type: 'queued_command', prompt: text } }),
    row(6, { type: 'user', uuid: 'echo-second', promptSource: 'queued', message: { content: text } }),
    row(7, { type: 'assistant', uuid: 'reply-second', message: { content: 'Second reply', stop_reason: 'end_turn' } }),
  ];
  await s.activityMonitor.poll();
  assert.deepEqual(inputs.all().map(entry => [entry.id, entry.speaker_kind, entry.body]), [
    ['terminal-in:claude:provider:dequeued-first', speaker, text], ['terminal-in:claude:provider:dequeued-second', speaker, text],
  ]);
  for (const order of ['first', 'second']) {
    for (const format of ['queue', 'echo']) {
      const entity_id = `terminal-in:claude:provider:${format}-${order}`;
      assert.equal(reader.getEntry({ entity_type: 'timeline', entity_id }).data.id, `terminal-in:claude:provider:dequeued-${order}`);
    }
  }
  assert.deepEqual(db.prepare("SELECT body FROM timeline WHERE kind='orchestrator_reply' ORDER BY seq").all().map(row => row.body), ['First reply', 'Second reply']);
});

test('terminal transcript processing continues while the memory writer throws or remains pending', async () => {
  const at = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' }, read = [];
  const slowWrite = Promise.withResolvers();
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {}, conversation: { endHistory() {} } };
  const records = ['First prompt', 'Second prompt'].map((text, index) => ({
    type: 'user', uuid: 'prompt-' + index, sessionId: 'provider', timestamp: new Date(at + index).toISOString(), message: { content: text },
  }));
  s.terminal = { request: async () => ({ records, historyDone: true }) };
  let writes = 0;
  const { deps } = claudeMemoryFixture(project, s, {
    claudeConversation: (_log, record) => read.push(record.uuid),
    recordMemoryRound() {
      if (++writes === 1) throw new Error('synthetic terminal writer failure');
      return slowWrite.promise;
    },
  });
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  assert.deepEqual(read, ['prompt-0', 'prompt-1']);
  assert.equal(writes, 2);
  slowWrite.resolve();
});

test('closing a Claude transcript saves the reply already received without a final stop', async () => {
  const at = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', agent: 'claude', cliActive: true, activitySince: at - 1, promptQueue: {}, conversation: { endHistory() {} } };
  s.terminal = { request: async () => ({ historyDone: true, records: [{
    type: 'assistant', uuid: 'partial', sessionId: 'provider', timestamp: new Date(at).toISOString(),
    message: { model: 'observed', content: 'Last text before exit', stop_reason: null },
  }] }) };
  const { deps, entries } = claudeMemoryFixture(project, s);
  deps.followClaude(project, s, { sessionId: 'provider', transcriptPath: '/fixture/provider.jsonl' });
  await s.activityMonitor.poll();
  assert.deepEqual(entries, []);
  s.activityMonitor.stop();
  s.activityMonitor.stop();
  await Promise.resolve();
  assert.deepEqual(entries.map(row => [row.speaker_kind, row.body, row.occurred_at, row.metadata.status, row.metadata.possiblyIncomplete]),
    [['orchestrator', 'Last text before exit', at, 'unknown', true]]);
});

test('Claude SSH terminal matches owner input and marks replies from its compacted transcript', async () => {
  const start = Date.now(), project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', projectId: project.id, sessionId: 'pty', agent: 'claude', memorySeat: 'orchestrator', cliActive: true, activitySince: start - 100,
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
  assert.deepEqual(entries.map(row => row.speaker_kind), ['owner', 'owner', 'orchestrator', 'system', 'unknown', 'orchestrator']);
  assert.equal(entries[0].body, owner);
  assert.equal(entries[0].provenance, 'hook_user_prompt');
  assert.equal(entries[1].body, owner);
  assert.equal(entries[1].provisional_id, entries[0].id);
  assert.equal(entries[2].body, reply);
  assert.equal(entries[2].speaker_seat, 'orchestrator');
  assert.deepEqual(entries[2].metadata, { status: 'completed', terminalId: s.terminalId, possiblyIncomplete: true });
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
  assert.deepEqual(saved.map(row => [row.kind, row.speaker_kind, row.body]), [
    ['session_input', 'unknown', 'Unknown terminal input'], ['orchestrator_reply', 'orchestrator', body],
  ]);
  assert.equal(saved[1].metadata.possiblyIncomplete, kind === 'ssh' ? true : undefined);
});

test('a legacy Codex terminal records its input before task_complete, then ignores the matching item', async () => {
  const at = Date.now(), text = 'A message sent during work', project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const saved = [], s = { terminalId: 'terminal', agent: 'codex', cliActive: true, activitySince: at - 1, promptQueue: { finish() {} },
    memoryOwnerSubmissions: [{ text, at }] };
  const event = (offset, payload) => ({ type: 'event_msg', timestamp: new Date(at + offset).toISOString(), payload });
  let records = [
    { type: 'session_meta', payload: { id: 'provider' } },
    event(1, { type: 'task_started', turn_id: 'turn' }),
    event(2, { type: 'user_message', message: text }),
  ];
  s.terminal = { request: async () => ({ snapshot: null, records }) };
  const deps = { sessions: new Map([[s.terminalId, s]]), monitorActivity: read => ({ poll: read, stop() {} }),
    codexConversation() {}, describeActions() {}, codexRecord() {}, noteSettings() {},
    recordMemoryRound: (_project, _cwd, { entries }) => saved.push(...entries) };
  Object.assign(deps, createShellEvents(deps));
  deps.watchCodexActivity(project, s, { cwd: project.path });
  await s.activityMonitor.poll();
  assert.deepEqual(saved.map(row => [row.speaker_kind, row.body]), [['owner', text]]);
  records = [
    event(3, { type: 'item_completed', item: { id: 'echo', type: 'UserMessage', content: [{ text }] } }),
    event(4, { type: 'agent_message', message: 'Reply' }),
    event(5, { type: 'task_complete', turn_id: 'turn' }),
  ];
  await s.activityMonitor.poll();
  assert.deepEqual(saved.map(row => [row.speaker_kind, row.body]), [['owner', text], ['orchestrator', 'Reply']]);
  records = [
    event(6, { type: 'task_started', turn_id: 'next' }),
    event(7, { type: 'agent_message', message: 'Reply before disconnect' }),
  ];
  await s.activityMonitor.poll();
  s.activityMonitor.stop();
  await Promise.resolve();
  assert.deepEqual([saved[2]?.body, saved[2]?.occurred_at, saved[2]?.metadata?.status, saved[2]?.metadata?.possiblyIncomplete],
    ['Reply before disconnect', at + 7, 'unknown', true]);
});

test('a bound legacy Codex terminal persists its submitted input and joins the rollout receipt', async () => {
  const at = Date.now(), text = 'Remember the submitted text', project = { id: 'project', kind: 'ssh', path: '/fixture' };
  const s = { terminalId: 'terminal', projectId: project.id, reportedThreadId: 'provider', agent: 'codex', cliActive: true,
    activitySince: at - 1, submissions: new SubmissionTracker(), promptQueue: { finish() {} } };
  const saved = [], sessions = new Map([[s.terminalId, s]]);
  s.terminal = { request: async () => ({ snapshot: null, records: [
    { type: 'event_msg', timestamp: new Date(at + 1).toISOString(), payload: { type: 'task_started', turn_id: 'turn' } },
    { type: 'event_msg', timestamp: new Date(at + 2).toISOString(), payload: { type: 'user_message', message: text } },
  ] }) };
  const deps = { sessions, store: { projects: [project] }, monitorActivity: read => ({ poll: read }),
    codexConversation() {}, describeActions() {}, codexRecord() {}, noteSettings() {}, isLocalAgentCommand,
    recordMemoryRound: (_project, _cwd, { entries }) => saved.push(...entries) };
  Object.assign(deps, createShellEvents(deps));
  deps.watchCodexActivity(project, s, { cwd: project.path });
  const ownerWrite = observeOwnerTerminalWrites((_name, handler) => handler, sessions, () => at, deps.rememberTerminalInput);
  const send = ownerWrite('terminal:write', (_id, data) => s.submissions.write(data));
  send(s.terminalId, text + '\r', true);
  s.needsInput = { message: 'A CLI question' };
  send(s.terminalId, 'Reply to a dialog\r');
  s.needsInput = null;
  send(s.terminalId, text + '\r');
  await Promise.resolve();
  assert.deepEqual(saved.map(row => [row.kind, row.body]), [['owner_ask', text]]);
  await s.activityMonitor.poll();
  assert.deepEqual(saved.slice(1).map(row => [row.provisional_id, row.body]), [[saved[0].id, text]]);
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
  const durations = [];
  for (let i = 1; i <= 30; i++) {
    const before = performance.now();
    assert.ok((await write(i)).available);
    durations.push(performance.now() - before);
  }
  const p95 = durations.sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1];
  assertLatency(t, '30 round writes over the main-process worker channel, P95', p95, 25);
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
