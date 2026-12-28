const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentCalls } = require('../electron/features/agents/agent-calls.cjs');
const { bindRoleConversation, ciWatchEndText, leadRunRegistry, roleEndText } = require('../electron/features/agents/lead-runs.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { readRoomTimeline } = require('../electron/features/memory/room-timeline.cjs');

const ended = id => roleEndText({ id, reason: 'exit', exitCode: 0 });
const ci = ciWatchEndText({ commit: '9a50ac576d1', state: 'completed', failed: 1, runs: [{ status: 'fail', workflow: 'Build', failedJobs: ['Windows x64 build'] }] });
// What Claude Code records for a long paste: the typed text inside its paste block.
const pasted = text => `\n\n<pasted_content id="9f5e">\n${text}\n</pasted_content id="9f5e">\n`;

function nativeLead(t, agent, status = 'queued') {
  const project = { id: 'project', kind: 'local' }, sent = [], marked = new Set();
  const s = { agent, terminalId: 'pane', nativeRuntimeSessionId: agent + '-runtime', nativeStructured: true, sessionKey: randomUUID() };
  const key = (id, notice) => `${id}:${notice.kind}:${notice.id}:${notice.sequence ?? ''}`;
  const deps = { sessions: new Map([[s.terminalId, s]]), randomUUID, AgentCalls, report: assert.ifError,
    routing: { seatsInfo: () => ({ conductor: true }) }, hasRoleNotice: (id, notice) => marked.has(key(id, notice)),
    markRoleNotice: (id, notice) => marked.add(key(id, notice)),
    nativeSessions: { switchState: () => ({ phase: 'stable' }),
      async send(_id, _runtime, message, source) { sent.push({ ...message, source }); return { status }; } } };
  Object.assign(deps, createNativeHost(deps));
  t.after(() => deps.discardRoleEnds(s.terminalId));
  return { s, project, deps, sent, marked };
}

function signedRuns(t, s, leadScope) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-notice-sender-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const projectPath = fs.mkdtempSync(path.join(folder, 'project-')), runtime = fs.mkdtempSync(path.join(folder, 'runtime-'));
  s.bootstrapFile = path.join(runtime, 'pane.json');
  const write = scope => fs.writeFileSync(s.bootstrapFile, JSON.stringify({ projectId: s.terminalId, projectPath, sessionKey: s.sessionKey,
    ...(scope && { leadScope: scope }) }), { mode: 0o600 });
  write(leadScope);
  return { write, projectPath, save: runs => leadRunRegistry(s.bootstrapFile, folder, new Map(), Date.now, async () => {})
    .save(runs.map(run => ({ cwd: projectPath, calledAt: Date.now(), ...run }))) };
}

test('after restart only a later, received success for the same task and lead retires a failed member of a batch', async t => {
  const { s, project, deps, sent } = nativeLead(t, 'claude', 'consumed'), scope = randomUUID(), runs = signedRuns(t, s, scope);
  const [old, other, taskId, different, redo] = Array.from({ length: 5 }, () => randomUUID());
  const batch = { id: randomUUID(), members: [old, other] }, failure = { seat: 'backend', startedAt: 100, batch };
  const success = { seat: 'backend', taskId: different, startedAt: 110, reason: 'exit', answerRead: true };
  runs.write(randomUUID());
  await runs.save([{ ...success, id: randomUUID() }]);
  runs.write(scope);
  await runs.save([{ id: old, ...failure, taskId }, { id: other, ...failure, taskId: different },
    { ...success, id: randomUUID(), startedAt: 100 }, { ...success, id: randomUUID(), reason: 'error' },
    { ...success, id: randomUUID(), answerRead: false }, { ...success, id: redo, taskId, answerRead: false }]);
  deps.markRoleNotice(s.terminalId, { id: redo, kind: 'finished' });
  Object.assign(deps, createNativeHost(deps));
  await deps.roleEnded(s, project, { id: old, reason: 'no-result' });
  assert.equal(deps.hasRoleNotice(s.terminalId, { id: old, kind: 'finished' }), true);
  await deps.roleEnded(s, project, { id: other, reason: 'error' });
  assert.deepEqual(sent.map(message => message.clientMessageId), [other]);
});

test('a retry read before its signed entry expired still retires only the old failure in its own conversation', async t => {
  const { s, project, deps, sent } = nativeLead(t, 'codex', 'consumed'), runs = signedRuns(t, s);
  project.path = runs.projectPath;
  s.roleDeliveryId = bindRoleConversation(s.bootstrapFile, s.agent, 'thread').id;
  const [old, retry, taskId] = [randomUUID(), randomUUID(), randomUUID()];
  deps.readRoleTask = async (_project, id) => ({ taskId, next: id === old ? { runId: retry } : null });
  deps.readRunView = async (_project, id) => ({ view: { startedAt: id === old ? 100 : 101 } });
  deps.readLeadHandback = async (_s, _project, id) => ({ state: 'ended', reason: id === old ? 'error' : 'exit', source: 'finish-role' });
  deps.runFacts = { read: async () => [{ id: retry, found: true }] };
  await deps.roleEnded(s, project, { id: old, reason: 'error' });
  assert.deepEqual([sent.length, deps.hasRoleNotice(s.terminalId, { id: old, kind: 'finished' })], [0, true]);
});

test('a native lead of each CLI hears one role end once: busy queueing, its taking, a restart and a switch never repeat it', async t => {
  for (const agent of ['claude', 'codex', 'agy']) {
    const h = nativeLead(t, agent), id = randomUUID(), releases = [];
    await h.deps.roleEnded(h.s, h.project, { id, reason: 'exit', exitCode: 0 }, replay => releases.push(replay));
    await h.deps.roleEnded(h.s, h.project, { id, reason: 'exit', exitCode: 0 }, replay => releases.push(replay));
    assert.deepEqual(h.sent.map(message => [message.text, message.source]), [[ended(id), 'system']], `${agent}: queued once while busy`);
    assert.deepEqual(releases, [true], `${agent}: the repeat goes on without a second message`);
    h.deps.roleInputEvent(h.s, { type: 'input.receipt', payload: { clientMessageId: h.sent[0].clientMessageId, status: 'consumed' } });
    assert.deepEqual(releases, [true, false]);
    assert.equal(h.marked.size, 1, `${agent}: recorded as told when the lead takes it`);
    const restarted = { ...h, deps: { ...h.deps } };
    Object.assign(restarted.deps, createNativeHost(restarted.deps));
    await restarted.deps.roleEnded(h.s, h.project, { id, reason: 'exit', exitCode: 0 });
    await restarted.deps.flushRoleEnds(h.s.terminalId);
    assert.equal(h.sent.length, 1, `${agent}: a restarted or switched host reads the same record`);
  }
});

test('a native lead is not told about a result it already read, nor about a run of another conversation', async t => {
  const h = nativeLead(t, 'claude', 'delivered'), runs = signedRuns(t, h.s, null);
  const read = randomUUID(), unread = randomUUID(), other = randomUUID();
  await runs.save([{ id: read, answerRead: true }, { id: unread }]);
  await h.deps.roleEnded(h.s, h.project, { id: read, reason: 'exit', exitCode: 0 });
  assert.deepEqual(h.sent, []);
  assert.equal(h.deps.hasRoleNotice(h.s.terminalId, { id: read, kind: 'finished' }), true, 'counted as told, so no later lead hears it');
  const scope = randomUUID();
  runs.write(randomUUID());
  await runs.save([{ id: other }]);
  runs.write(scope);
  h.s.nativeSpec = { leadScope: scope };
  await h.deps.roleEnded(h.s, h.project, { id: other, reason: 'exit', exitCode: 0 });
  assert.deepEqual(h.sent, [], 'a new conversation does not hear a run of the previous one');
});

// Each message is its text, or its whole content.
function replayRouter(t, agent, messages) {
  const provider = { create(spec, emit) {
    const stream = createEventStream(spec, emit, () => 200);
    let state = 'stopped';
    return {
      async resume() {
        stream.provider('restarted');
        stream.turn('replay-turn');
        messages.forEach((message, index) => stream.publish('item.upsert', { kind: 'user-message', status: 'completed',
          content: typeof message === 'string' ? { text: message } : message },
          { itemId: `r:${index}`, replay: true }));
        stream.turn(null);
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: 'restarted' };
      },
      snapshot: () => ({ ...stream.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const api = { facts: () => [], usage: { summary: () => ({}) }, credentials: { clear: () => ({ saved: false }) } };
  const providers = agent === 'claude' ? { claude: { ...api, ...provider } } : { [agent]: provider, claude: api };
  const router = createRouter({ ...providers, settings: { get: () => ({ claudePath: 'api-then-terminal' }) },
    resolveSpec: (terminalId, kind) => ({ owner: 'gui', projectId: 'p', terminalId, cwd: '/fake', agent: kind, providerSessionId: 'restarted' }),
    emit() {} });
  t.after(() => router.close());
  return router;
}

test('replayed history of each CLI keeps single and merged notices as the system’s, and owner words as the owner’s', async t => {
  const [a, b] = [randomUUID(), randomUUID()];
  const texts = [ended(a), `${ended(a)} ${ended(b)} ${ci}`, `${ended(a)}\n${ci}`, pasted(`${ended(a)} ${ended(b)}`),
    `[Agentrix notice ${randomUUID()}] ${ended(b)} ${ci}`,
    `[Agentrix] Role wait ${a}: the owner allowed your change of role x-qa-1 and it holds now; go on with what they asked.`, `这两条为什么又来了？${ended(a)} ${ended(b)}`];
  for (const agent of ['claude', 'codex', 'agy']) {
    const router = replayRouter(t, agent, texts);
    await router.start('t', { agent, resume: true });
    const users = router.snapshot('t').events.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
    assert.deepEqual(users.map(event => event.payload.content.internal === true), [true, true, true, true, true, true, false], agent);
  }
});

test('a replayed team change reads as the system’s in its current words and those of earlier releases; owner prose stays the owner’s', async t => {
  const tail = ' These seats replace the ones you were told before, including the table in the routing guide: frontend = 前端 (scoped writes): Build the UI.';
  const texts = ['Agentrix: this is your team as it stands now.' + tail.replace('the ones', 'any'), "Agentrix: the owner changed this team's roles." + tail, 'Agentrix: the owner changed model routing.' + tail,
    '我改了这个团队的角色，你看看这些座位还对吗？'];
  const router = replayRouter(t, 'claude', texts);
  await router.start('t', { agent: 'claude', resume: true });
  const users = router.snapshot('t').events.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
  assert.deepEqual(users.map(event => event.payload.content.internal === true), [true, true, true, false]);
});

test('a replayed owner message of pictures alone stays the owner’s though it carries the mode note', async t => {
  const text = "Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before. Agentrix runs this session in conductor mode: follow the guide.";
  const messages = [{ text, images: ['data:image/png;base64,iVBORw0KGgo='] }, { text, images: [], imagesOmitted: true }, { text }];
  for (const agent of ['claude', 'codex', 'agy']) {
    const router = replayRouter(t, agent, messages);
    await router.start('t', { agent, resume: true });
    const users = router.snapshot('t').events.filter(event => event.type === 'item.upsert' && event.payload.kind === 'user-message');
    assert.deepEqual(users.map(event => event.payload.content.internal === true), [false, false, true], agent);
  }
});

test('old stored notices, single or merged inside Claude Code’s paste block, read back as the system’s', () => {
  using db = openMemoryDb(':memory:');
  const insert = db.prepare(`INSERT INTO timeline (id,kind,speaker_kind,speaker_agent,provider_session_id,body,provenance,occurred_at,recorded_at,
    metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const rows = [['single', ended(randomUUID())], ['merged', pasted(`${ended(randomUUID())} ${ci}`)],
    ['owner', `请看看这条：${pasted(ci)}`], ['plain', 'Please look at the build']];
  rows.forEach(([id, body], index) => insert.run(id, 'session_input', 'unknown', 'claude', 'thread', body, 'transcript_backfill', 1000 + index, 1000 + index,
    JSON.stringify({ terminalId: 'pane' })));
  const segment = { providerSessionId: 'thread', agent: 'claude', runIds: [], startedAt: 0, endedAt: 9999 };
  const { rows: read } = readRoomTimeline(db, { segment, terminalId: 'pane', limit: 10 });
  assert.deepEqual(Object.fromEntries(read.map(row => [row.id, row.is_internal])), { single: 1, merged: 1, owner: 0, plain: 0 });
});
