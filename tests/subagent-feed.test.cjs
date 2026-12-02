const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { FINAL_LIMIT, FINAL_TTL } = require('../electron/features/agents/subagent-feed.cjs');
const { encodeClaudeCwd, findClaudeSession } = require('../electron/claude-sessions.cjs');
const { containedFile, findRolloutSession, rolloutFiles } = require('../electron/session-files.cjs');
const { ConversationLog, claudeConversation, codexConversation } = require('../electron/conversation.cjs');
const { registerAgentsIpc } = require('../electron/features/agents/ipc.cjs');
const { createIpcAdapter } = require('../electron/shared/ipc.cjs');
const { createRunFacts } = require('../electron/app/run-facts.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { createMemoryReader } = require('../electron/features/memory/query.cjs');
const { createMemoryWriter } = require('../electron/features/memory/write.cjs');

const BASE = Date.UTC(2026, 0, 1), iso = seconds => new Date(BASE + seconds * 1000).toISOString();
const lines = records => records.map(record => JSON.stringify(record) + '\n').join('');

test('worker user messages carry channel provenance, never a guess from brief contents', async t => {
  const f = await fixture(t), sessionId = dispatch(f, 'sources', 'claude');
  const call = f.calls.byId('dispatch:sources');
  call.planner = { kind: 'planner', agent: 'claude', model: 'claude-opus-5-5' };
  const project = path.join(f.claudeHome, 'projects', encodeClaudeCwd(f.cwd));
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, `${sessionId}.jsonl`), lines([
    { type: 'user', uuid: 'brief', timestamp: iso(1), sessionId, message: { content: 'owner-looking ordinary words' } },
    { type: 'user', uuid: 'owner-input', timestamp: iso(2), sessionId, message: { content: '# Shared context for this task\n# Ledger r13' } },
    { type: 'user', uuid: 'resume-brief', timestamp: iso(3), sessionId, message: { content: 'Roundtable minutes' } },
  ]));
  f.calls.ownerInput(call.id, 'owner-input');
  assert.equal(f.calls.dispatch({ type: 'dispatch-input', id: 'sources', sessionId, entryId: 'u:owner-input', inputId: 'owner-input', origin: 'owner' }), true);
  const feed = await f.calls.feed(call.id);
  assert.deepEqual(feed.entries.map(entry => entry.sender), [call.planner, { kind: 'owner' }, call.planner]);
  assert.deepEqual(f.calls.snapshot()[0].items[0].state, 'running');
});

test('an in-process Agent prompt records the spawning reply model, never its requested child model', async t => {
  const f = await fixture(t);
  const parent = start('source-task', f.cwd); parent.message.model = 'claude-opus-5-5';
  await fs.writeFile(path.join(f.folder, 'agent-source-task.jsonl'), lines(childRecords()));
  await fs.writeFile(path.join(f.folder, 'agent-source-task.meta.json'), JSON.stringify({ toolUseId: 'source-task' }));
  f.calls.apply(parent); await f.calls.work;
  const feed = await f.calls.feed('agent:source-task');
  assert.deepEqual(feed.entries.find(entry => entry.role === 'user').sender, { kind: 'planner', agent: 'claude', model: 'claude-opus-5-5' });
});

test('Codex input aliases retain the owner and a helper cannot invent an owner message', async t => {
  const f = await fixture(t), sessionId = dispatch(f, 'codex-sender');
  const call = f.calls.byId('dispatch:codex-sender');
  call.planner = { kind: 'planner', agent: 'claude', model: 'claude-opus-5-5' };
  await rollout(f, sessionId, {}, [
    { type: 'event_msg', timestamp: iso(1), payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'rollout-owner', client_id: 'owner-control', content: [{ type: 'text', text: '# Ledger r13' }] } } },
    { type: 'event_msg', timestamp: iso(2), payload: { type: 'user_message', client_id: 'fake-control', message: 'Same owner-looking text' } },
  ]);
  f.calls.ownerInput(call.id, 'owner-control');
  f.calls.dispatch({ type: 'dispatch-input', id: call.key, sessionId, entryId: 'u:rpc-owner', inputId: 'owner-control', origin: 'owner' });
  f.calls.dispatch({ type: 'dispatch-input', id: call.key, sessionId, entryId: 'u:rpc-fake', inputId: 'fake-control', origin: 'owner' });
  const feed = await f.calls.feed(call.id);
  assert.deepEqual(feed.entries.map(entry => entry.sender), [{ kind: 'owner' }, call.planner]);
  const revision = feed.revision;
  assert.equal(f.calls.dispatch({ type: 'dispatch-input', id: call.key, sessionId: 'another-thread', entryId: 'u:rpc-owner', origin: 'owner' }), false);
  assert.equal((await f.calls.feed(call.id)).revision, revision);
});

test('resume replays identifier provenance from the project record and late input facts never change completion or review', async t => {
  const db = openMemoryDb(':memory:'), queries = [], reader = createMemoryReader(db), writer = createMemoryWriter(db);
  t.after(() => db.close());
  const facts = createRunFacts({ projectOf: () => ({ kind: 'local', path: '/project' }), memory: {
    record() {},
    async openProjectMemory(project, op, query) {
      queries.push({ op, ...query });
      return { available: true, facts: reader.listRunFacts(query) };
    },
  } });
  const f = await fixture(t, { terminalId: 'terminal', facts }), sessionId = dispatch(f, 'resume-sender', 'claude');
  const call = f.calls.byId('dispatch:resume-sender');
  call.planner = { kind: 'planner', agent: 'codex', model: 'gpt-6.1-sol' };
  writer.createRun({ run_id: 'previous-run', title: 'Previous run', description: 'Synthetic run', provider_session_id: sessionId });
  const stored = [
    { type: 'intervention', id: 'previous-run', messageId: 'owner-before-resume' },
    { type: 'intervention', id: 'legacy-run', messageId: 'legacy-owner' },
    { type: 'dispatch-input', id: 'previous-run', sessionId, entryId: 'u:old-owner', inputId: 'owner-before-resume', origin: 'owner' },
    { type: 'dispatch-input', id: 'previous-run', sessionId, entryId: 'u:old-brief', origin: 'planner' },
    { type: 'intervention', id: call.key, messageId: 'owner-a', text: 'First owner message', at: BASE + 2100 },
    { type: 'intervention', id: call.key, messageId: 'owner-b', text: 'Second owner message', at: BASE + 2200 },
    { type: 'dispatch-input', id: call.key, sessionId, entryId: 'u:resumed-owner', inputId: 'resume-input', ownerMessageIds: ['owner-a', 'owner-b'], origin: 'owner' },
    { type: 'intervention', id: 'previous-run', messageId: 'withdrawn-owner', text: 'Withdrawn owner message', at: BASE + 2300 },
    { type: 'withdrawn', id: 'previous-run', messageId: 'withdrawn-owner' },
    { type: 'dispatch-input', id: 'previous-run', sessionId, entryId: 'u:withdrawn-transcript', inputId: 'withdrawn-owner', origin: 'owner' },
  ];
  for (const fact of stored) assert.equal(writer.run_fact({ at: BASE, inputId: null, ownerMessageIds: [], ...fact }).added, 1);
  const project = path.join(f.claudeHome, 'projects', encodeClaudeCwd(f.cwd)); await fs.mkdir(project, { recursive: true });
  const messageIds = ['old-owner', 'old-brief', 'resumed-owner', 'legacy-owner', 'withdrawn-transcript', 'minutes'];
  await fs.writeFile(path.join(project, `${sessionId}.jsonl`), lines(messageIds.map((uuid, index) =>
    ({ type: 'user', uuid, sessionId, timestamp: iso(index + 1), message: { content: 'Identical text' } }))));
  const feed = await f.calls.feed(call.id);
  assert.deepEqual(queries[0], { op: 'run-facts', runId: call.key, sessionId, messageIds, types: ['dispatch-input', 'intervention', 'withdrawn'] });
  assert.deepEqual(feed.entries.find(item => item.id === 'u:old-owner').sender, { kind: 'owner' }, 'an earlier run of the same session keeps its owner');
  assert.deepEqual(feed.entries.find(item => item.id === 'u:legacy-owner').sender, { kind: 'owner' }, 'an unlinked legacy run matches by the transcript message ID');
  assert.deepEqual(feed.entries.find(item => item.id === 'u:resumed-owner').sender, call.planner, 'the assembled resume brief belongs to the planner');
  assert.deepEqual(feed.entries.filter(item => ['u:owner-a', 'u:owner-b'].includes(item.id)).map(item => [item.text, item.sender]),
    [['First owner message', { kind: 'owner' }], ['Second owner message', { kind: 'owner' }]], 'owner words retain their admitted identities outside the helper envelope');
  assert.deepEqual(feed.entries.find(item => item.id === 'u:withdrawn-transcript').sender, { kind: 'planner', agent: null, model: null });
  assert.equal(feed.entries.some(item => item.text === 'Withdrawn owner message'), false);
  const lateBundle = { type: 'dispatch-input', id: call.key, sessionId, entryId: 'u:minutes', inputId: 'late-envelope', origin: 'planner', ownerMessageIds: ['late-owner'] };
  f.calls.dispatch(lateBundle);
  f.calls.ownerInput(call.id, 'late-owner', { text: 'Owner text arrived after the envelope fact', at: BASE + 4500 });
  f.calls.dispatch(lateBundle);
  assert.equal((await f.calls.feed(call.id)).entries.some(item => item.clientMessageId === 'late-owner' && item.sender.kind === 'owner'), true);
  f.calls.dispatch({ type: 'dispatch-end', id: call.key, model: call.model, effort: call.effort, fast: call.fast,
    endedAt: BASE + 10000, reason: 'error', exitCode: 1, outputTokens: null, activeMs: null }); await f.calls.work;
  const finished = f.finished.length, state = call.pendingReview;
  assert.equal(state, true);
  f.calls.ownerInput(call.id, 'late-control');
  assert.equal(f.calls.dispatch({ type: 'dispatch-input', id: call.key, sessionId, entryId: 'u:minutes', inputId: 'late-control', origin: 'owner' }), true);
  assert.deepEqual((await f.calls.feed(call.id)).entries.at(-1).sender, { kind: 'owner' });
  assert.equal(call.done, true); assert.equal(call.pendingReview, state); assert.equal(f.finished.length, finished);
});

test('dispatch input and receipt events become run facts, and a refusal reads back at once while the record is unavailable', async t => {
  const written = [], memory = { openProjectMemory: async () => ({ available: false }), record: (project, cwd, data) => written.push({ cwd, facts: data.facts }) };
  const facts = createRunFacts({ memory, projectOf: () => ({ kind: 'ssh', path: '/remote' }) });
  const f = await fixture(t, { terminalId: 'terminal', facts }), sessionId = dispatch(f, 'recorded', 'claude');
  assert.equal(f.calls.dispatch({ type: 'dispatch-input', id: 'recorded', sessionId: 'another-thread', entryId: 'u:other', origin: 'planner', at: 6 }), false);
  f.calls.dispatch({ type: 'dispatch-input', id: 'recorded', sessionId, entryId: 'u:brief', origin: 'planner', at: 7 });
  f.calls.dispatch({ type: 'dispatch-receipt', id: 'recorded', messageId: 'message-1', status: 'rejected', reason: 'worker_ended_before_read', at: 8 });
  assert.deepEqual(written, [
    { cwd: f.cwd, facts: [{ type: 'dispatch-input', id: 'recorded', sessionId, entryId: 'u:brief', inputId: null, origin: 'planner', ownerMessageIds: [], at: 7 }] },
    { cwd: f.cwd, facts: [{ type: 'control-receipt', id: 'recorded', messageId: 'message-1', status: 'rejected', reason: 'worker_ended_before_read', at: 8 }] },
  ]);
  assert.deepEqual((await facts.read('terminal', f.cwd, { runId: 'recorded', types: ['control-receipt'] })).map(fact => [fact.status, fact.reason]),
    [['rejected', 'worker_ended_before_read']]);
});
const start = (id, cwd, background = true) => ({ type: 'assistant', timestamp: iso(0), cwd,
  message: { content: [{ type: 'tool_use', name: 'Agent', id, input: { model: 'sonnet', effort: 'high', description: `Synthetic task ${id}`, run_in_background: background } }] } });
const result = (id, toolUseResult = {}, error = false) => ({ type: 'user', timestamp: iso(10), toolUseResult,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'Synthetic receipt.', is_error: error }] } });
const notice = (id, status = 'completed', seconds = 10) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: iso(seconds),
  content: `<task-notification><tool-use-id>${id}</tool-use-id><status>${status}</status></task-notification>` });
const childRecords = (suffix = '') => [
  { type: 'user', uuid: `u${suffix}`, parentUuid: null, isSidechain: true, timestamp: iso(1), message: { content: 'Inspect the synthetic parser.' } },
  { type: 'assistant', uuid: `a${suffix}`, parentUuid: `u${suffix}`, isSidechain: true, timestamp: iso(3),
    message: { id: `reply${suffix}`, model: 'claude-sonnet-5-5', usage: { input_tokens: 8, cache_read_input_tokens: 3, output_tokens: 20 },
      content: [{ type: 'text', text: `Synthetic finding${suffix}.` }, { type: 'tool_use', id: `read${suffix}`, name: 'Read', input: { file_path: 'fixture.cjs' } }] } },
  { type: 'user', uuid: `r${suffix}`, parentUuid: `a${suffix}`, isSidechain: true, timestamp: iso(4),
    message: { content: [{ type: 'tool_result', tool_use_id: `read${suffix}`, content: 'Synthetic file body.' }] } },
];

async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrix-feed-'));
  const cwd = path.join(root, 'project'), codexHome = path.join(root, 'codex'), claudeHome = path.join(root, 'claude');
  const folder = path.join(claudeHome, 'projects', encodeClaudeCwd(cwd), 'parent-session', 'subagents');
  await fs.mkdir(folder, { recursive: true }); await fs.mkdir(path.join(codexHome, 'sessions'), { recursive: true });
  const events = [], finished = [];
  const calls = new AgentCalls({ codexHome, claudeHome, since: BASE, feedChanged: event => events.push(event),
    finished: (call, event) => finished.push({ call: { ...call }, event }), ...options });
  calls.setFolder(folder);
  t.after(async () => { calls.dispose(); await fs.rm(root, { recursive: true, force: true }); });
  return { root, cwd, codexHome, claudeHome, folder, calls, events, finished };
}
async function task(f, id = 'worker', records = childRecords()) {
  const filename = path.join(f.folder, `agent-${id}.jsonl`);
  await fs.writeFile(filename, lines(records));
  await fs.writeFile(path.join(f.folder, `agent-${id}.meta.json`), JSON.stringify({ toolUseId: id, model: 'sonnet' }));
  f.calls.apply(start(id, f.cwd)); await f.calls.work;
  return filename;
}
function dispatch(f, id, agent = 'codex', sessionId = `session-${id}`, cwd = f.cwd) {
  f.calls.dispatch({ type: 'dispatch-start', id, agent, sessionId, cwd, role: '执行', title: `Dispatch ${id}`,
    model: agent === 'codex' ? 'gpt-6.1-sol' : 'claude-sonnet-5-5', effort: 'high', fast: null, startedAt: BASE });
  return sessionId;
}
function endDispatch(f, id) {
  f.calls.dispatch({ type: 'dispatch-end', id, model: 'gpt-6.1-sol', effort: 'high', fast: null,
    endedAt: BASE + 10000, reason: 'exit', exitCode: 0, outputTokens: 20, activeMs: 2000 });
}
async function rollout(f, sessionId, extra = {}, records = []) {
  const filename = path.join(f.codexHome, 'sessions', `rollout-synthetic-${sessionId}.jsonl`);
  await fs.writeFile(filename, lines([{ type: 'session_meta', timestamp: iso(0), payload: { id: sessionId, cwd: f.cwd, source: 'exec', ...extra } }, ...records]));
  return filename;
}

test('Claude Task feeds reuse the parent parser in a separate log, update incrementally, and keep stable ids through rebinding', async t => {
  const f = await fixture(t), records = childRecords(), filename = await task(f);
  const log = new ConversationLog();
  for (const record of records) claudeConversation(log, { ...record, isSidechain: false }, f.cwd);
  const first = await f.calls.feed('agent:worker');
  assert.deepEqual(first.entries, log.snapshot().map(entry => entry.role === 'user' ? { ...entry, sender: { kind: 'planner', agent: 'claude', model: null } } : entry));
  assert.ok(first.entries.some(entry => entry.role === 'tool' && entry.tool.done));
  assert.deepEqual(f.calls.snapshot()[0].items[0], { id: 'agent:worker', state: 'running', title: 'Synthetic task worker', role: '通用',
    startedAt: BASE, endedAt: null, viewable: true, hidden: false, seat: 'developer', seatSource: 'inferred', expected: null, worktree: f.cwd });
  await fs.appendFile(filename, lines([{ type: 'assistant', uuid: 'later', timestamp: iso(5), isSidechain: true,
    message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Later synthetic step.' }] } }]));
  const next = await f.calls.feed('agent:worker');
  assert.ok(next.revision > first.revision); assert.equal(next.entries.at(-1).text, 'Later synthetic step.');
  assert.equal(first.entries.length, log.snapshot().length, 'an old revision is an immutable snapshot');
  await fs.writeFile(path.join(f.folder, 'agent-rebound.jsonl'), lines(childRecords('-rebound')));
  await fs.rm(path.join(f.folder, 'agent-worker.meta.json'));
  f.calls.apply(result('worker', { agentId: 'rebound', isAsync: true })); await f.calls.work;
  const rebound = await f.calls.feed('agent:worker');
  assert.equal(rebound.id, first.id); assert.ok(rebound.entries.some(entry => entry.text === 'Synthetic finding-rebound.'));
  assert.ok(!rebound.entries.some(entry => entry.text === 'Later synthetic step.'));
});

test('preparing and missing transcripts are not viewable; late metadata makes them readable without changing the call id', async t => {
  const f = await fixture(t);
  f.calls.apply(start('late', f.cwd)); await f.calls.work;
  assert.equal(f.calls.snapshot()[0].items[0].viewable, false);
  await assert.rejects(f.calls.feed('agent:late'), { code: 'unavailable' });
  await fs.writeFile(path.join(f.folder, 'agent-late.meta.json'), JSON.stringify({ toolUseId: 'late', model: 'sonnet' }));
  await fs.writeFile(path.join(f.folder, 'agent-late.jsonl'), lines(childRecords()));
  const feed = await f.calls.feed('agent:late');
  assert.equal(feed.id, 'agent:late'); assert.ok(feed.entries.length); assert.equal(f.calls.snapshot()[0].items[0].viewable, true);
});

test('dispatched Codex exec workers resolve their own rollout identity and reuse the main Codex parser', async t => {
  const f = await fixture(t), sessionId = dispatch(f, 'codex');
  const records = [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'user_message', message: 'Synthetic Codex task.' } },
    { type: 'event_msg', timestamp: iso(2), payload: { type: 'agent_message', message: 'Synthetic Codex answer.' } }];
  const filename = await rollout(f, sessionId, {}, records);
  const feed = await f.calls.feed('dispatch:codex'), log = new ConversationLog();
  for (const record of (await fs.readFile(filename, 'utf8')).trim().split('\n').map(JSON.parse)) codexConversation(log, record, f.cwd);
  assert.deepEqual(feed.entries, log.snapshot().map(entry => entry.role === 'user' ? { ...entry, sender: { kind: 'planner', agent: null, model: null } } : entry)); assert.equal(feed.agent, 'Codex'); assert.equal(feed.startedAt, BASE);
  assert.equal(feed.rate, null); assert.equal(feed.fast, null);
  const partial = lines([{ type: 'event_msg', timestamp: iso(3), payload: { type: 'agent_message', message: 'Synthetic partial answer.' } }]);
  await fs.appendFile(filename, partial.slice(0, -8));
  assert.equal((await f.calls.feed('dispatch:codex')).revision, feed.revision);
  await fs.appendFile(filename, partial.slice(-8));
  assert.equal((await f.calls.feed('dispatch:codex')).entries.at(-1).text, 'Synthetic partial answer.');
  f.calls.dispatch({ type: 'dispatch-rate', id: 'codex', outputTokens: 40, activeMs: 2000 });
  assert.equal(f.calls.snapshot()[0].rate.outputTokens, 40);
  assert.equal(f.calls.snapshot()[0].rate.activeMs, 2000);
  endDispatch(f, 'codex'); await f.calls.work;
  assert.equal((await f.calls.feed('dispatch:codex')).state, 'done');
});

test('Codex dispatch cwd aliases retain the worker feed and token-rate records', async t => {
  const f = await fixture(t), alias = path.join(f.root, 'project-alias');
  await fs.mkdir(f.cwd);
  await fs.symlink(f.cwd, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const sessionId = dispatch(f, 'cwd-alias', 'codex', 'session-cwd-alias', alias);
  const filename = await rollout(f, sessionId, {}, [
    { type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Aliased worker output.' } },
  ]);
  assert.equal(await findRolloutSession(path.join(f.codexHome, 'sessions'), sessionId, alias), filename);
  const feed = await f.calls.feed('dispatch:cwd-alias');
  assert.equal(feed.entries.at(-1).text, 'Aliased worker output.');
  f.calls.dispatch({ type: 'dispatch-rate', id: 'cwd-alias', outputTokens: 40, activeMs: 2000 });
  assert.equal((await f.calls.feed('dispatch:cwd-alias')).rate.outputTokens, 40);
});

test('dispatched Claude workers use dispatch cwd rather than the parent cwd and never fall back to another project', async t => {
  const f = await fixture(t), workerCwd = path.join(f.root, 'worker-worktree');
  const sessionId = dispatch(f, 'claude', 'claude', 'claude-session', workerCwd);
  const project = path.join(f.claudeHome, 'projects', encodeClaudeCwd(workerCwd)); await fs.mkdir(project, { recursive: true });
  const records = childRecords().map(record => ({ ...record, isSidechain: false, sessionId }));
  await fs.writeFile(path.join(project, `${sessionId}.jsonl`), lines(records));
  assert.ok((await f.calls.feed('dispatch:claude')).entries.some(entry => entry.text === 'Synthetic finding.'));
  assert.equal(await findClaudeSession(f.cwd, sessionId, f.claudeHome, { strict: true }), null);
  dispatch(f, 'wrong-project', 'claude', sessionId);
  await assert.rejects(f.calls.feed('dispatch:wrong-project'), { code: 'unavailable' });
});

test('contained files keep their trusted root spelling across aliases and repeated handle checks', async t => {
  const f = await fixture(t), filename = await task(f), alias = path.join(f.root, 'claude-alias');
  await fs.symlink(f.claudeHome, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const candidate = path.join(alias, path.relative(f.claudeHome, filename));
  const verified = await containedFile(alias, candidate, { exact: true });
  assert.equal(verified, path.resolve(candidate));
  const file = await fs.open(verified, 'r');
  try { assert.equal(await containedFile(alias, verified, { file, exact: true }), verified); }
  finally { await file.close(); }
  const other = path.join(f.folder, 'agent-other.jsonl'); await fs.writeFile(other, lines(childRecords('-other')));
  const wrongFile = await fs.open(other, 'r');
  try { assert.equal(await containedFile(alias, verified, { file: wrongFile, exact: true }), null); }
  finally { await wrongFile.close(); }
  assert.equal(await containedFile(alias, filename, { exact: true }), null, 'a canonical path outside the lexical root is not a capability');
});

test('aliased CLI homes support Task, Codex and Claude dispatch feeds through cached and tail-reset reads', async t => {
  const f = await fixture(t), codexHome = path.join(f.root, 'codex-alias'), claudeHome = path.join(f.root, 'claude-alias');
  for (const [target, alias] of [[f.codexHome, codexHome], [f.claudeHome, claudeHome]]) {
    await fs.symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  }
  const calls = new AgentCalls({ codexHome, claudeHome, since: BASE }); t.after(() => calls.dispose());
  const folder = path.join(claudeHome, 'projects', encodeClaudeCwd(f.cwd), 'parent-session', 'subagents');
  const aliased = { ...f, codexHome, claudeHome, calls, folder }; calls.setFolder(folder);
  const filename = await task(aliased);
  assert.ok((await calls.feed('agent:worker')).entries.some(entry => entry.text === 'Synthetic finding.'));
  await fs.rename(filename, `${filename}.old`); await fs.writeFile(filename, lines(childRecords('-aliased')));
  assert.ok((await calls.feed('agent:worker')).entries.some(entry => entry.text === 'Synthetic finding-aliased.'));
  const sessionId = dispatch(aliased, 'codex');
  await rollout(aliased, sessionId, {}, [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Aliased Codex answer.' } }]);
  const codexFeed = await calls.feed('dispatch:codex');
  assert.equal(codexFeed.entries.at(-1).text, 'Aliased Codex answer.');
  assert.deepEqual(await calls.feed('dispatch:codex'), codexFeed);
  const claudeId = dispatch(aliased, 'claude', 'claude', 'aliased-session');
  const transcript = path.join(claudeHome, 'projects', encodeClaudeCwd(f.cwd), `${claudeId}.jsonl`);
  await fs.writeFile(transcript, lines(childRecords().map(record => ({ ...record, isSidechain: false, sessionId: claudeId }))));
  const claudeFeed = await calls.feed('dispatch:claude');
  assert.ok(claudeFeed.entries.some(entry => entry.text === 'Synthetic finding.'));
  assert.deepEqual(await calls.feed('dispatch:claude'), claudeFeed);
});

test('an aliased trusted root still rejects redirected descendants in exact mode and escaped descendants in either mode', async t => {
  const f = await fixture(t), filename = await task(f), alias = path.join(f.root, 'claude-alias');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await fs.symlink(f.claudeHome, alias, linkType);
  const projects = path.join(alias, 'projects'), redirected = path.join(projects, 'redirected');
  await fs.symlink(f.folder, redirected, linkType);
  const candidate = path.join(redirected, path.basename(filename));
  assert.equal(await containedFile(projects, candidate, { exact: true }), null);
  assert.equal(await containedFile(projects, candidate), path.resolve(candidate));
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'escape.jsonl'), lines(childRecords()));
  await fs.symlink(outside, path.join(projects, 'escaped'), linkType);
  for (const exact of [true, false]) assert.equal(await containedFile(projects, path.join(projects, 'escaped', 'escape.jsonl'), { exact }), null);
});

test('rollout discovery rejects another session, another cwd, ambiguous identities and traversal-like session ids', async t => {
  const f = await fixture(t), directory = path.join(f.codexHome, 'sessions');
  dispatch(f, 'wrong-id'); await rollout(f, 'session-wrong-id', { id: 'different' });
  await assert.rejects(f.calls.feed('dispatch:wrong-id'), { code: 'unavailable' });
  dispatch(f, 'wrong-cwd'); await rollout(f, 'session-wrong-cwd', { cwd: path.join(f.root, 'other-project') });
  await assert.rejects(f.calls.feed('dispatch:wrong-cwd'), { code: 'unavailable' });
  dispatch(f, 'duplicate'); const duplicate = await rollout(f, 'session-duplicate');
  await fs.copyFile(duplicate, path.join(directory, 'rollout-second-session-duplicate.jsonl'));
  await assert.rejects(f.calls.feed('dispatch:duplicate'), { code: 'unavailable' });
  for (const id of ['../escape', '..\\escape', '/absolute', 'C:\\absolute']) {
    assert.equal(await findRolloutSession(directory, id, f.cwd), null);
    assert.equal(await findClaudeSession(f.cwd, id, f.claudeHome, { strict: true }), null);
  }
  assert.equal(await containedFile(directory, path.join(f.root, 'outside.jsonl')), null);
});

test('junction escapes are rejected for dispatched Claude and Task subagents before any outside transcript is opened', async t => {
  const f = await fixture(t), outside = path.join(f.root, 'outside'); await fs.mkdir(outside);
  const escapedCwd = path.join(f.root, 'escaped-project'), projectLink = path.join(f.claudeHome, 'projects', encodeClaudeCwd(escapedCwd));
  await fs.writeFile(path.join(outside, 'escape-session.jsonl'), lines(childRecords()));
  await fs.symlink(outside, projectLink, process.platform === 'win32' ? 'junction' : 'dir');
  dispatch(f, 'escape', 'claude', 'escape-session', escapedCwd);
  const open = fs.open, opened = [];
  t.mock.method(fs, 'open', (...args) => { opened.push(args[0]); return open(...args); });
  await assert.rejects(f.calls.feed('dispatch:escape'), { code: 'unavailable' });
  await fs.rename(f.folder, `${f.folder}-original`);
  await fs.writeFile(path.join(outside, 'agent-escaped.meta.json'), JSON.stringify({ toolUseId: 'escaped' }));
  await fs.writeFile(path.join(outside, 'agent-escaped.jsonl'), lines(childRecords()));
  await fs.symlink(outside, f.folder, process.platform === 'win32' ? 'junction' : 'dir');
  f.calls.apply(start('escaped', f.cwd)); await f.calls.work;
  await assert.rejects(f.calls.feed('agent:escaped'), { code: 'unavailable' });
  assert.equal(opened.some(filename => String(filename).includes(`${path.sep}outside${path.sep}`)), false);
  assert.equal(f.calls.snapshot().flatMap(group => group.items).some(item => item.viewable), false);
});

test('SSH and unspecified CLI homes never probe local dispatch transcripts', async t => {
  const f = await fixture(t, { local: false }), open = t.mock.method(fs, 'open'), readdir = t.mock.method(fs, 'readdir');
  f.calls.apply(start('remote-task', f.cwd)); dispatch(f, 'remote-dispatch');
  await assert.rejects(f.calls.feed('agent:remote-task'), { code: 'unavailable' });
  await assert.rejects(f.calls.feed('dispatch:remote-dispatch'), { code: 'unavailable' });
  assert.equal(open.mock.callCount(), 0); assert.equal(readdir.mock.callCount(), 0);
  assert.ok(f.calls.snapshot().flatMap(group => group.items).every(item => !item.viewable));
  const unbound = new AgentCalls(); t.after(() => unbound.dispose());
  dispatch({ ...f, calls: unbound }, 'unbound');
  await assert.rejects(unbound.feed('dispatch:unbound'), { code: 'unavailable' });
  assert.equal(open.mock.callCount(), 0); assert.equal(readdir.mock.callCount(), 0);
});

test('each revision returns at most the newest 400 entries and marks the first retained entry omitted', async t => {
  const f = await fixture(t), records = Array.from({ length: 405 }, (_, i) => ({ type: 'assistant', uuid: `step-${i}`, isSidechain: true,
    timestamp: iso(i), message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: `Synthetic step ${i}` }] } }));
  await task(f, 'bounded', records);
  const feed = await f.calls.feed('agent:bounded');
  assert.equal(feed.entries.length, 400); assert.equal(feed.entries[0].text, 'Synthetic step 5');
  assert.equal(feed.entries[0].omitted, true); assert.equal(feed.entries.at(-1).text, 'Synthetic step 404');
  assert.equal(feed.entries.filter(entry => entry.omitted).length, 1);
});

test('entry-only and header-only changes push a newer revision, coalesced to four per second with trailing delivery', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE });
  const f = await fixture(t), filename = await task(f);
  assert.equal(f.events.length, 1);
  const initial = await f.calls.feed('agent:worker');
  for (let i = 0; i < 5; i++) {
    await fs.appendFile(filename, lines([{ type: 'assistant', uuid: `stream-${i}`, isSidechain: true, timestamp: iso(5),
      message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: `Synthetic stream ${i}` }] } }]));
    f.calls.refresh('worker'); await f.calls.work;
  }
  assert.equal(f.events.length, 1);
  const latest = await f.calls.feed('agent:worker'); assert.ok(latest.revision > initial.revision);
  t.mock.timers.tick(249); assert.equal(f.events.length, 1);
  t.mock.timers.tick(1); assert.equal(f.events.length, 2); assert.equal(f.events.at(-1).revision, latest.revision);
  const unchanged = await f.calls.feed('agent:worker'); assert.equal(unchanged.revision, latest.revision);
  f.calls.apply(notice('worker')); await f.calls.work;
  t.mock.timers.tick(250);
  assert.equal(f.events.length, 3); assert.ok(f.events.at(-1).revision > latest.revision);
  assert.equal((await f.calls.feed('agent:worker')).state, 'reviewing');
  f.calls.reset(); const count = f.events.length;
  t.mock.timers.tick(250); assert.equal(f.events.length, count + 1, 'reset replaces queued content with the retirement revision');
  assert.ok(f.events.at(-1).revision > latest.revision);
  await assert.rejects(f.calls.feed('agent:worker'), /^Error: gone$/);
  t.mock.timers.tick(1000); assert.equal(f.events.length, count + 1, 'no stale content callbacks follow retirement');
});

test('repeated full resets notify an open split of gone even while a content revision is pending', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE });
  const f = await fixture(t), filename = await task(f), before = await f.calls.feed('agent:worker');
  await fs.appendFile(filename, lines([{ type: 'assistant', uuid: 'pending', timestamp: iso(5), isSidechain: true,
    message: { content: [{ type: 'text', text: 'Pending synthetic step.' }] } }]));
  const pending = await f.calls.feed('agent:worker'); assert.ok(pending.revision > before.revision);
  f.calls.reset(); f.calls.reset();
  await assert.rejects(f.calls.feed('agent:worker'), /^Error: gone$/);
  assert.equal(f.events.length, 1);
  t.mock.timers.tick(250);
  assert.equal(f.events.length, 2); assert.equal(f.events.at(-1).callId, before.id);
  assert.ok(f.events.at(-1).revision > pending.revision);
  t.mock.timers.tick(1000); assert.equal(f.events.length, 2);
  assert.ok(before.entries.length, 'the split can retain its last successful snapshot');
});

test('folder changes retire removed Task feeds with a newer revision while preserving dispatched and completed feeds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE });
  const f = await fixture(t);
  await task(f, 'removed'); const removed = await f.calls.feed('agent:removed');
  await task(f, 'completed'); f.calls.apply(notice('completed')); await f.calls.work;
  const completed = await f.calls.feed('agent:completed');
  const sessionId = dispatch(f, 'kept'); await rollout(f, sessionId);
  const kept = await f.calls.feed('dispatch:kept');
  f.calls.setFolder(path.join(f.root, 'another-folder'));
  await assert.rejects(f.calls.feed(removed.id), /^Error: gone$/);
  assert.deepEqual(await f.calls.feed(completed.id), completed);
  assert.deepEqual(await f.calls.feed(kept.id), kept);
  t.mock.timers.tick(250);
  assert.ok(f.events.some(event => event.callId === removed.id && event.revision > removed.revision));
  assert.ok(!f.events.some(event => event.callId === kept.id && event.revision > kept.revision));
});

test('successful dispatch rows hide after three seconds while their final snapshots expire at thirty minutes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE });
  const f = await fixture(t), sessionId = dispatch(f, 'finished');
  await rollout(f, sessionId, {}, [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Final synthetic answer.' } }]);
  await f.calls.feed('dispatch:finished'); endDispatch(f, 'finished'); await f.calls.work;
  const final = await f.calls.feed('dispatch:finished'); assert.equal(final.state, 'done');
  // The live row hides; the call stays in the snapshot as a hidden done row for 最近完成 (30 min, as its feed).
  const rows = () => f.calls.snapshot().flatMap(group => group.items).map(({ id, state, hidden }) => [id, state, hidden]);
  t.mock.timers.tick(3000); assert.deepEqual(rows(), [['dispatch:finished', 'done', true]]);
  assert.equal(f.calls.byId('dispatch:finished').hidden, true);
  assert.deepEqual(await f.calls.feed('dispatch:finished'), final);
  t.mock.timers.tick(FINAL_TTL - 3001); assert.deepEqual(await f.calls.feed('dispatch:finished'), final);
  t.mock.timers.tick(1); await assert.rejects(f.calls.feed('dispatch:finished'), /^Error: gone$/);
  // The row counts from the recorded end (BASE + 10 s), so it leaves just after thirty minutes from there.
  t.mock.timers.tick(10000); assert.equal(rows().length, 1);
  t.mock.timers.tick(1); assert.deepEqual(f.calls.snapshot(), []);
  assert.equal(f.calls.dispatch({ type: 'dispatch-start', id: 'finished' }), false, 'expired feed cannot resurrect its receipt');
});

test('completed feed retention is bounded at twenty calls, including after a preserving reset', async t => {
  // macOS can deliver file notifications after all of these fast workers have already ended.
  t.mock.method(require('node:fs'), 'watch', () => ({ on() {}, close() {} }));
  const f = await fixture(t);
  for (let i = 0; i <= FINAL_LIMIT; i++) {
    const id = `final-${i}`, sessionId = dispatch(f, id); await rollout(f, sessionId);
    endDispatch(f, id); await f.calls.work;
  }
  await assert.rejects(f.calls.feed('dispatch:final-0'), /^Error: gone$/);
  for (let i = 1; i <= FINAL_LIMIT; i++) assert.equal((await f.calls.feed(`dispatch:final-${i}`)).state, 'done');
  assert.equal(f.calls.feeds.entries.size, FINAL_LIMIT);
  f.calls.reset(true);
  assert.equal((await f.calls.feed(`dispatch:final-${FINAL_LIMIT}`)).state, 'done');
});

test('dispatch completion waits for an older directory walk before discovering its new rollout', async t => {
  t.mock.method(require('node:fs'), 'watch', () => ({ on() {}, close() {} }));
  const f = await fixture(t), directory = path.join(f.codexHome, 'sessions'), readdir = fs.readdir;
  const scanned = Promise.withResolvers(), resume = Promise.withResolvers();
  let held = false;
  t.after(() => resume.resolve());
  t.mock.method(fs, 'readdir', async (...args) => {
    const entries = await readdir(...args);
    if (args[0] === directory && !held) { held = true; scanned.resolve(); await resume.promise; }
    return entries;
  });
  const older = rolloutFiles(directory);
  await scanned.promise;
  const sessionId = dispatch(f, 'during-scan');
  await rollout(f, sessionId, {}, [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Created after the scan.' } }]);
  endDispatch(f, 'during-scan');
  await Promise.resolve(); resume.resolve();
  await older; await f.calls.work;
  const feed = await f.calls.feed('dispatch:during-scan');
  assert.equal(feed.state, 'done'); assert.equal(feed.entries.at(-1).text, 'Created after the scan.');
});

test('a final snapshot keeps its last verified contents if the transcript disappears before the end receipt', async t => {
  const f = await fixture(t), sessionId = dispatch(f, 'removed');
  const filename = await rollout(f, sessionId, {}, [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Last verified synthetic content.' } }]);
  const before = await f.calls.feed('dispatch:removed'); await fs.rm(filename);
  endDispatch(f, 'removed'); await f.calls.work;
  const after = await f.calls.feed('dispatch:removed');
  assert.equal(after.state, 'done'); assert.deepEqual(after.entries, before.entries); assert.ok(after.revision > before.revision);
});

test('a dispatched worker drains every bounded tail chunk before freezing its final snapshot', async t => {
  const f = await fixture(t), sessionId = dispatch(f, 'drain'), filename = await rollout(f, sessionId);
  await f.calls.feed('dispatch:drain');
  await fs.appendFile(filename, lines([
    { type: 'event_msg', payload: { type: 'synthetic_padding', text: 'x'.repeat(5 * 1024 * 1024) } },
    { type: 'event_msg', timestamp: iso(9), payload: { type: 'agent_message', message: 'The last synthetic step.' } },
  ]));
  endDispatch(f, 'drain'); await f.calls.work;
  assert.equal(f.calls.calls.get('drain').feedDrained, false);
  const final = await f.calls.feed('dispatch:drain');
  assert.equal(final.entries.at(-1).text, 'The last synthetic step.');
  assert.equal(f.calls.calls.get('drain').feedDrained, true); assert.equal(final.state, 'done');
});

test('a dispatched worker keeps its CLI home when the interactive terminal later changes homes', async t => {
  const f = await fixture(t); let currentHome = f.codexHome;
  const calls = new AgentCalls({ codexHome: () => currentHome }); t.after(() => calls.dispose());
  dispatch({ ...f, calls }, 'pinned');
  await rollout(f, 'session-pinned', {}, [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Original synthetic home.' } }]);
  currentHome = path.join(f.root, 'another-codex-home'); await fs.mkdir(path.join(currentHome, 'sessions'), { recursive: true });
  await rollout({ ...f, codexHome: currentHome }, 'session-pinned', {}, [{ type: 'event_msg', timestamp: iso(1), payload: { type: 'agent_message', message: 'Different synthetic home.' } }]);
  const feed = await calls.feed('dispatch:pinned');
  assert.equal(feed.entries.at(-1).text, 'Original synthetic home.');
});

test('rate-only notifications respect the per-call limit across consecutive seconds and deliver the latest revision', t => {
  const pushes = [];
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: BASE });
  const calls = new AgentCalls({ local: false, feedChanged: event => pushes.push({ ...event, at: Date.now() }) });
  t.after(() => calls.dispose());
  dispatch({ calls }, 'one', 'codex', 'one', '/synthetic'); dispatch({ calls }, 'two', 'codex', 'two', '/synthetic');
  for (let i = 1; i <= 40; i++) {
    for (const id of ['one', 'two']) calls.dispatch({ type: 'dispatch-rate', id, outputTokens: i, activeMs: i * 100 });
    t.mock.timers.tick(50);
  }
  for (const id of ['dispatch:one', 'dispatch:two']) {
    for (const offset of [0, 1000]) assert.equal(pushes.filter(event => event.callId === id && event.at >= BASE + offset && event.at < BASE + offset + 1000).length, 4);
    assert.equal(pushes.filter(event => event.callId === id).at(-1).revision, calls.feeds.entries.get(id).snapshot.revision);
  }
});

test('Claude completion records drain the last reply, deduplicate usage and notifications, and preserve success/failure/stop', async t => {
  const f = await fixture(t);
  for (const status of ['completed', 'failed', 'killed']) {
    const id = `result-${status}`, records = childRecords(), filename = await task(f, id, records.slice(0, 1));
    await fs.appendFile(filename, lines(records.slice(1)));
    const corrected = structuredClone(records[1]); corrected.uuid += '-correction'; corrected.message.usage.output_tokens = 25;
    corrected.message.content = []; await fs.appendFile(filename, lines([corrected]));
    f.calls.apply(notice(id, status)); await f.calls.work;
    const receipt = f.finished.at(-1);
    assert.equal(receipt.event.source, 'subagent'); assert.equal(receipt.event.id, `agent:${id}`);
    assert.equal(receipt.call.sourceAgent, 'claude'); assert.equal(receipt.event.model, 'claude-sonnet-5-5');
    assert.equal(receipt.event.totalOutputTokens, 25); assert.equal(receipt.event.inputTokens, 11); assert.equal(receipt.event.cachedTokens, 3);
    assert.equal(receipt.event.outputTokens, 25); assert.equal(receipt.event.activeMs, 2000);
    assert.equal(receipt.event.reason, status === 'completed' ? 'exit' : status === 'killed' ? 'killed' : 'error');
    assert.equal(receipt.event.exitCode, status === 'completed' ? 0 : null);
    f.calls.apply(notice(id, status)); f.calls.apply(result(id)); await f.calls.work;
  }
  assert.equal(f.finished.length, 3);
});

test('foreground, poll and stop receipts complete once; missing measurements stay null and history replay never counts', async t => {
  const f = await fixture(t, { local: false });
  f.calls.apply(start('foreground', f.cwd, false)); f.calls.apply(result('foreground'));
  assert.deepEqual(f.finished[0].event, { id: 'agent:foreground', source: 'subagent', model: 'unreported', effort: 'high', fast: null,
    endedAt: BASE + 10000, reason: 'exit', exitCode: 0, outputTokens: null, activeMs: null, inputTokens: null, cachedTokens: null, totalOutputTokens: null });
  f.calls.apply(start('poll', f.cwd)); f.calls.apply(result('poll', { backgroundTaskId: 'poll-task' }));
  f.calls.apply({ ...start('poll-request', f.cwd), message: { content: [{ type: 'tool_use', name: 'TaskOutput', id: 'poll-request', input: { task_id: 'poll-task' } }] } });
  f.calls.apply(result('poll-request', { task: { task_id: 'poll-task', status: 'failed' } }));
  f.calls.apply(start('stop', f.cwd)); f.calls.apply(result('stop', { agentId: 'stop-task', isAsync: true }));
  f.calls.apply({ ...start('stop-request', f.cwd), message: { content: [{ type: 'tool_use', name: 'TaskStop', id: 'stop-request', input: { task_id: 'stop-task' } }] } });
  f.calls.apply(result('stop-request'));
  assert.deepEqual(f.finished.map(value => value.event.reason), ['exit', 'error', 'killed']);
  f.calls.reset(); f.calls.history(true);
  f.calls.apply(start('replayed', f.cwd)); f.calls.apply(result('replayed'));
  f.calls.history(false); f.calls.apply(result('replayed'));
  assert.equal(f.finished.length, 3);
  f.calls.apply({ ...start('old', f.cwd), timestamp: new Date(BASE - 2000).toISOString() });
  f.calls.apply({ ...result('old'), timestamp: new Date(BASE - 1000).toISOString() });
  assert.equal(f.finished.length, 3);
  f.calls.apply(start('foreground', f.cwd, false)); f.calls.apply(result('foreground'));
  assert.equal(f.finished.length, 3, 'reset/replayed tool identities cannot count a finished run again');
});

test('resumed subagent metrics exclude earlier replies while the feed retains its conversation history', async t => {
  const f = await fixture(t), old = childRecords('-old'), current = childRecords('-new');
  for (const record of current) record.timestamp = iso(Date.parse(record.timestamp) / 1000 - BASE / 1000 + 5);
  await fs.writeFile(path.join(f.folder, 'agent-resumed.meta.json'), JSON.stringify({ toolUseId: 'resumed' }));
  await fs.writeFile(path.join(f.folder, 'agent-resumed.jsonl'), lines([...old, ...current]));
  f.calls.apply({ ...start('resumed', f.cwd), timestamp: iso(5) }); await f.calls.work;
  f.calls.apply(notice('resumed')); await f.calls.work;
  assert.equal(f.finished[0].event.totalOutputTokens, 20); assert.equal(f.finished[0].event.activeMs, 2000);
  assert.equal(f.finished[0].event.inputTokens, 11);
  const feed = await f.calls.feed('agent:resumed');
  assert.ok(feed.entries.some(entry => entry.text === 'Synthetic finding-old.'));
  assert.ok(feed.entries.some(entry => entry.text === 'Synthetic finding-new.'));
  f.calls.apply({ ...notice('resumed'), operation: 'remove', timestamp: iso(20) });
  assert.equal((await f.calls.feed('agent:resumed')).endedAt, BASE + 10000, 'review delivery cannot change the completion timestamp');
});

test('transcript rotation and truncation reset only that feed; an in-flight old read cannot publish after reset', async t => {
  const f = await fixture(t), filename = await task(f);
  const first = await f.calls.feed('agent:worker');
  await fs.rename(filename, `${filename}.old`); await fs.writeFile(filename, lines(childRecords('-replacement')));
  const rotated = await f.calls.feed('agent:worker');
  assert.ok(rotated.revision > first.revision); assert.ok(rotated.entries.some(entry => entry.text === 'Synthetic finding-replacement.'));
  assert.ok(!rotated.entries.some(entry => entry.text === 'Synthetic finding.'));
  await fs.writeFile(filename, '\n'); assert.deepEqual((await f.calls.feed('agent:worker')).entries, []);
  const open = fs.open; let release, began;
  const started = new Promise(resolve => { began = resolve; });
  t.mock.method(fs, 'open', async (...args) => {
    if (args[0] === filename) { began(); await new Promise(resolve => { release = resolve; }); }
    return open(...args);
  });
  const pending = f.calls.feed('agent:worker'); await started;
  f.calls.reset(); release(); await assert.rejects(pending, /gone/);
  assert.deepEqual(f.calls.snapshot(), []);
});

test('the IPC validates terminal ownership, rejects cross-terminal call capabilities and uses the shared sender guard', async t => {
  const f = await fixture(t); await task(f);
  const other = new AgentCalls(); t.after(() => other.dispose());
  const handlers = new Map(), webContents = { mainFrame: { url: 'agentrix://app/index.html' } }, window = { webContents };
  const { handle } = createIpcAdapter({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, getWindow: () => window, t: value => value });
  const sessions = new Map([['one', { terminalId: 'one', projectId: 'project', calls: f.calls }], ['two', { terminalId: 'two', projectId: 'project', calls: other }]]);
  registerAgentsIpc({ handle, getSession: id => sessions.get(id), findProject: id => {
    if (!['one', 'two', 'remote'].includes(id)) throw new Error('missing project');
    return { id: 'project', kind: id === 'remote' ? 'ssh' : 'local' };
  } });
  const invoke = (id, callId) => handlers.get('terminal:subagent-feed')({ sender: webContents, senderFrame: webContents.mainFrame }, id, callId);
  assert.equal((await invoke('one', 'agent:worker')).ok, true);
  assert.deepEqual(await invoke('two', 'agent:worker'), { ok: false, error: 'gone' });
  assert.deepEqual(await invoke('remote', 'agent:worker'), { ok: false, error: '远程项目暂不支持查看角色详情。' });
  assert.equal((await invoke('one', 'agent:../escape')).ok, false);
  sessions.set('two', { terminalId: 'two', projectId: 'different-project', calls: f.calls });
  assert.deepEqual(await invoke('two', 'agent:worker'), { ok: false, error: 'gone' });
  await assert.rejects(handlers.get('terminal:subagent-feed')({ sender: {}, senderFrame: webContents.mainFrame }, 'one', 'agent:worker'), /Rejected IPC sender/);
});

test('preload exposes read-only feed fetch and unsubscribable notifications, with no host native-answer or managed bridges', async () => {
  let bridge; const invoked = [], listeners = new Map();
  vm.runInNewContext(await fs.readFile(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8'), { require: name => {
    assert.equal(name, 'electron'); return { contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } },
      ipcRenderer: { invoke: (...args) => { invoked.push(args); }, on: (channel, listener) => listeners.set(channel, listener),
        removeListener: (channel, listener) => { assert.equal(listeners.get(channel), listener); listeners.delete(channel); } } };
  } });
  bridge.subagentFeed('terminal', 'agent:worker'); assert.deepEqual(invoked, [['terminal:subagent-feed', 'terminal', 'agent:worker']]);
  const events = [], unsubscribe = bridge.onSubagentFeed(event => events.push(event));
  const event = { terminalId: 'terminal', callId: 'agent:worker', revision: 3 };
  listeners.get('terminal:subagent-feed')({}, event); assert.deepEqual(events, [event]);
  unsubscribe(); assert.equal(listeners.size, 0);
  for (const name of ['answerNativeApproval', 'answerNativeQuestion', 'managedPrompt']) assert.equal(name in bridge, false);
});

test('unreadable subagent feeds return a plain reason instead of the raw unavailable code', async t => {
  const f = await fixture(t);
  f.calls.dispatch({
    type: 'dispatch-declared', id: 'starting-run', agent: 'codex', role: '审查', title: 'Starting',
    cwd: f.cwd, worktree: f.cwd, requested: { model: 'gpt-test', effort: 'high', fast: false },
    helperPid: 1111, source: 'dispatch', at: BASE,
  });
  await assert.rejects(f.calls.feed('dispatch:starting-run'), error => error.code === 'unavailable' && error.message !== 'unavailable' && /启动/.test(error.message));

  f.calls.dispatch({
    type: 'dispatch-end', id: 'starting-run', model: 'unreported', effort: null, fast: null,
    exitCode: 1, reason: 'unconfirmed', outputTokens: null, activeMs: null, endedAt: BASE + 1000,
  });
  await assert.rejects(f.calls.feed('dispatch:starting-run'), error => error.code === 'unavailable' && error.message !== 'unavailable' && /未能启动/.test(error.message));

  dispatch(f, 'agy-run', 'agy', 'agy-session');
  await assert.rejects(f.calls.feed('dispatch:agy-run'), error => error.code === 'unavailable' && error.message !== 'unavailable' && /CLI/.test(error.message));

  f.calls.dispatch({
    type: 'dispatch-end', id: 'agy-run', model: 'agy:gemini-4-neon', effort: 'high', fast: false,
    exitCode: null, reason: 'killed', outputTokens: null, activeMs: null, endedAt: BASE + 2000,
  });
  await assert.rejects(f.calls.feed('dispatch:agy-run'), error => error.code === 'unavailable' && error.message !== 'unavailable' && /异常结束/.test(error.message));

  const remote = await fixture(t, { local: false });
  dispatch(remote, 'remote-run');
  await assert.rejects(remote.calls.feed('dispatch:remote-run'), error => error.code === 'unavailable' && error.message !== 'unavailable' && /远程项目/.test(error.message));
});
