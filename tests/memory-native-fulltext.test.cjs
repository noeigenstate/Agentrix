const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { test } = require('node:test');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { MAX_FRAME } = require('../electron/features/codex-app-server/codex-rpc.cjs');
const { createMainMemory } = require('../electron/features/memory/ipc.cjs');
const { openMemoryDb, resolveDbPath } = require('../electron/features/memory/db.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { promptText } = require('../electron/prompt-queue.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { temporary } = require('./helpers/agy-runtime.cjs');

const READ_BUDGET = 4 * 1024 * 1024;
const LONG = '开头🙂\n' + '汉🙂\\\n'.repeat(500000) + '全文结束🙂';
const PARTS = ['开头🙂', '汉'.repeat(200000), '字'.repeat(200000), '全文结束🙂'];
const SURVIVING = '这段收到过。';
const SAME_PREVIEW = '字'.repeat(65536);
const SYNTHETIC_KEY = 'sk-ant-test-native-memory';
const AGY_ID = '670f1895-da18-4944-b596-4e80e0c3c387';

function rpcPeer(handle) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const send = row => child.stdout.write(JSON.stringify(row) + '\n');
  const oversizedText = (before, after) => {
    child.stdout.write(before);
    const chunk = Buffer.alloc(1024 * 1024, 'x');
    for (let offset = 0; offset <= MAX_FRAME; offset += chunk.length) child.stdout.write(chunk);
    child.stdout.write(after + '\n');
  };
  child.stdin = new Writable({ write(chunk, _encoding, done) {
    const { id, method, params } = JSON.parse(chunk);
    if (id !== undefined) queueMicrotask(() => handle(method, params, result => send({ id, result }),
      (code, message) => send({ id, error: { code, message } }), send, oversizedText));
    done();
  } });
  return child;
}

function codexFixture() {
  const threadId = 'memory-thread';
  const child = rpcPeer((method, params, result, reject, send, oversizedText) => {
    if (method === 'initialize') return result({ userAgent: 'codex/0.166.0' });
    if (method === 'thread/start') return result({ thread: { id: threadId }, cwd: params.cwd, sandbox: { type: 'dangerFullAccess' }, model: 'provider-model' });
    if (!params.threadId) return reject(-32602, 'missing threadId');
    if (method !== 'turn/start') return reject(-32601, 'unexpected method');
    const scenario = params.input[0].text, turnId = 'turn-' + scenario, itemId = 'reply-' + scenario;
    const turn = { id: turnId, status: 'inProgress' };
    const notice = (method, data) => send({ method, params: { threadId, turnId, ...data } });
    result({ turn });
    notice('turn/started', { turn });
    notice('item/completed', { item: { id: `input-${scenario}`, type: 'userMessage', clientId: params.clientUserMessageId, content: params.input } });
    const delta = text => notice('item/agentMessage/delta', { itemId, delta: text });
    if (scenario === 'lost') {
      delta(SURVIVING);
      oversizedText('{"method":"item/agentMessage/delta","params":{"delta":"', '"}}');
    } else if (scenario === 'final') {
      notice('model/rerouted', { toModel: 'rerouted-model' });
      delta(LONG.slice(0, 95));
      notice('item/completed', { item: { id: itemId, type: 'agentMessage', text: LONG } });
    } else if (scenario === 'turn-items') {
      turn.items = [{ id: itemId, type: 'agentMessage', text: PARTS.join('') }];
    } else {
      delta(LONG);
    }
    notice('turn/completed', { turn: { ...turn, status: 'completed' } });
  });
  const factory = createCodexRuntime({ resolveExecutable: () => 'fixture', spawnProcess: () => child, stopChild: async () => {}, platform: 'linux' });
  return { factory };
}

function agyFixture(root) {
  const configOptions = [{ id: 'mode', currentValue: 'default' }];
  const child = rpcPeer((method, params, result, reject, send, oversizedText) => {
    if (method === 'initialize') return result({ protocolVersion: 1 });
    if (method === 'session/new') return result({ sessionId: AGY_ID, configOptions });
    if (method !== 'session/prompt') return reject(-32601, 'unexpected method');
    const chunk = text => send({ method: 'session/update', params: { sessionId: AGY_ID,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    const scenario = params.prompt[0].text;
    if (scenario === 'lost') {
      chunk(SURVIVING);
      oversizedText('{"method":"session/update","params":{"update":{"content":{"text":"', '"}}}}');
    } else if (scenario === 'final') {
      for (const part of PARTS) chunk(part);
    } else {
      chunk(LONG);
    }
    result({ stopReason: 'end_turn' });
  });
  const factory = createAgyRuntime({ dataDir: root, resolveExecutable: () => 'fixture', spawnProcess: () => child, stopChild: async () => {} });
  return { factory };
}

function claudeFixture(root, published) {
  const fake = fakeSdk({ auto: false });
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value, 'utf8'), decryptString: value => value.toString('utf8') };
  const factory = createClaudeRuntime({ directory: root, safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'fixture' });
  factory.credentials.save(SYNTHETIC_KEY);
  const ready = once(published, 'claude-ready');
  return { factory, async reply(scenario) {
    await ready;
    const id = 'reply-' + scenario;
    const stream = (type, params = {}) => fake.emit({ type: 'stream_event', event: { type, ...params } });
    const assistant = (suffix, text) => fake.emit({ type: 'assistant', uuid: 'final-' + id + suffix,
      message: { id, content: [{ type: 'text', text }] } });
    stream('message_start', { message: { id } });
    stream('content_block_start', { index: 0, content_block: { type: 'text', text: scenario === 'delta' ? '  ' : '' } });
    const text = { lost: SURVIVING, final: LONG.slice(0, 95), 'same-preview': SAME_PREVIEW + '一' }[scenario] ?? LONG;
    stream('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
    if (scenario === 'lost') { fake.fail(new Error('frame_limit')); return; }
    stream('message_stop');
    if (scenario === 'final') assistant('', LONG + SYNTHETIC_KEY);
    if (scenario === 'same-preview') {
      assistant('1', SAME_PREVIEW + '一');
      assistant('2', SAME_PREVIEW + '二');
      assistant('3', SAME_PREVIEW + '一');
    }
    fake.emit({ type: 'result', uuid: 'result-' + id, user_message_uuid: scenario, subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0,
      usage: { input_tokens: 2, output_tokens: 3 } });
  } };
}

async function nativeFixture(t, agent) {
  let router, memory;
  t.after(async () => { await router?.close(); await memory?.flush(); });
  const root = await temporary(t), cwd = path.join(root, 'project'), published = new EventEmitter(), events = [];
  fs.mkdirSync(cwd);
  execFileSync('git', ['init', '--quiet', '--template='], { cwd, windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'unused-git-config') } });
  const project = { id: 'project', kind: 'local', path: cwd }, dbPath = resolveDbPath(cwd).dbPath;
  memory = createMainMemory({ userData: root });
  const providers = { codex: codexFixture, claude: claudeFixture, agy: agyFixture };
  const { factory, reply } = providers[agent](root, published);
  let saved, atWrite;
  const callbacks = createShellEvents({ store: { projects: [project] }, recordMemoryRound: (target, folder, data) => {
    const write = memory.openProjectMemory(target, 'write', data, folder);
    if (data.entries.some(entry => entry.kind === 'orchestrator_reply')) {
      atWrite = events.findLast(event => event.type === 'session.state');
      write.then(saved.resolve, saved.reject);
    }
    return write;
  } });
  const terminalId = 'terminal';
  router = createRouter({ claude: { facts: () => [] }, [agent]: factory, settings: { get: () => ({ claudePath: 'api-only', codexPermissions: 'full' }) },
    resolveSpec: () => ({ projectId: project.id, terminalId, cwd, kind: 'local', owner: 'gui', permissions: 'full',
      geminiDir: root, env: { HOME: root, USERPROFILE: root } }),
    terminal() { assert.fail('fixture switched to its terminal'); },
    emit(event) {
      events.push(event);
      if (event.type === 'routing.updated' && event.payload.observed?.model === 'fake-model') published.emit('claude-ready');
    }, ...callbacks });
  const { runtimeSessionId } = await router.start(terminalId, { agent });
  return async scenario => {
    const start = events.length;
    saved = Promise.withResolvers();
    await router.send(terminalId, runtimeSessionId, { clientMessageId: scenario, text: scenario }, 'owner');
    await reply?.(scenario);
    assert.equal((await saved.promise).available, true);
    const db = openMemoryDb(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT body, metadata_json, speaker_model FROM timeline WHERE kind = 'orchestrator_reply' ORDER BY seq DESC LIMIT 1").get();
      assert.ok(row);
      const inputs = db.prepare("SELECT id, provider_session_id FROM timeline WHERE kind = 'owner_ask' AND body = ?").all(scenario);
      assert.equal(inputs.length, 1);
      assert.ok(inputs[0].provider_session_id);
      if (agent !== 'claude' || scenario !== 'lost') {
        assert.ok(inputs[0].id.startsWith(`native-in:${agent}:`));
        assert.equal(db.prepare('SELECT count(*) AS n FROM timeline_aliases WHERE timeline_id = ?').get(inputs[0].id).n, 1);
      }
      assert.ok(atWrite.type === 'session.state' && ['idle', 'failed'].includes(atWrite.payload.state), 'publish the turn outcome before starting the write');
      const publicEvents = events.slice(start);
      assert.ok(publicEvents.every(event => event.type !== 'reply.capture'));
      assert.ok(Buffer.byteLength(JSON.stringify(router.snapshot(terminalId))) <= READ_BUDGET);
      return { body: row.body, model: row.speaker_model, metadata: JSON.parse(row.metadata_json), publicEvents };
    } finally { db.close(); }
  };
}

for (const agent of ['codex', 'claude', 'agy']) test(`${agent} saves replies before the public preview is clipped and marks a lost frame`, { timeout: 30000 }, async t => {
  const run = await nativeFixture(t, agent), preview = agent === 'claude' ? 65536 : 262144;
  assert.ok(Buffer.byteLength(LONG) > READ_BUDGET && Buffer.byteLength(LONG) < MAX_FRAME);
  const streamed = await run('delta');
  assert.equal(streamed.body, agent === 'claude' ? '  ' + LONG : LONG);
  const metadata = agent === 'agy' ? { status: 'unknown', possiblyIncomplete: true, terminalId: 'terminal' } : { status: 'completed', terminalId: 'terminal' };
  assert.deepEqual(streamed.metadata, metadata);
  const delta = streamed.publicEvents.find(event => event.type === 'item.delta');
  assert.equal(delta.payload.text.length, preview);
  const final = await run('final');
  assert.equal(final.body, agent === 'agy' ? PARTS.join('') : LONG + (agent === 'claude' ? '<secret>' : ''));
  assert.deepEqual(final.metadata, metadata);
  const finalItem = final.publicEvents.findLast(event => event.type === 'item.upsert' && event.payload.kind === 'agent-message');
  assert.equal(finalItem.payload.content.text.length, preview);
  assert.ok(!JSON.stringify(final.publicEvents).includes(SYNTHETIC_KEY));
  if (agent === 'codex') {
    assert.equal(streamed.model, 'provider-model');
    assert.equal(final.model, 'rerouted-model');
    assert.equal((await run('turn-items')).body, PARTS.join(''));
  }
  if (agent === 'claude') {
    const samePreview = await run('same-preview');
    assert.equal(samePreview.body, SAME_PREVIEW + '一\n\n' + SAME_PREVIEW + '二');
    assert.equal(samePreview.publicEvents.filter(event => event.type === 'item.upsert' && event.payload.kind === 'agent-message').length, 1);
  }
  const lost = await run('lost');
  assert.equal(lost.body, SURVIVING);
  assert.equal(lost.metadata.possiblyIncomplete, true);
  assert.equal(lost.metadata.status, agent === 'codex' ? 'completed' : 'unknown');
  if (agent !== 'claude') assert.ok(lost.publicEvents.some(event => event.type === 'item.dropped'));
});

for (const [agent, transport] of [['claude', 'claude-sdk'], ['codex', 'codex-app-server'], ['agy', 'agy-acp']]) {
  test(`${agent} reconciles an accepted input with its final provider observation`, async () => {
    const project = { id: 'project' }, spec = { agent, owner: 'gui', projectId: project.id, terminalId: 'terminal', runtimeSessionId: 'runtime' };
    const saved = [], { rememberNativeInput, observeNativeMemory } = createShellEvents({ store: { projects: [project] }, promptText,
      recordMemoryRound: (_project, _cwd, { entries }) => saved.push(...entries) });
    const text = 'Accepted text before the provider record';
    const observe = (type, payload, extra = {}) => observeNativeMemory(spec, { type, payload, transport, receivedAtMs: 1700000000000,
      providerSessionId: 'provider', turnId: 'turn', ...extra });
    rememberNativeInput(spec, { text, clientMessageId: 'client' }, 'owner');
    observe('input.receipt', { clientMessageId: 'client', status: 'queued' });
    observe('input.receipt', { clientMessageId: 'client', status: 'queued' });
    await Promise.resolve();
    assert.deepEqual(saved.map(row => [row.provider_session_id, row.kind, row.body]), [['provider', 'owner_ask', text]]);
    const provisionalId = saved[0].id;
    observe('turn.started', { clientMessageId: 'client', origin: 'user' });
    const confirmed = { kind: 'user-message', status: 'completed', content: { text, clientMessageId: 'client' } };
    observe('item.upsert', confirmed, { itemId: agent === 'claude' ? 'client' : 'provider-item', occurredAtMs: 1700000000001 });
    observe('input.receipt', { clientMessageId: 'client', status: 'consumed' });
    observe('item.upsert', confirmed, { itemId: agent === 'claude' ? 'client' : 'provider-item', occurredAtMs: 1700000000001 });
    await Promise.resolve();
    assert.equal(saved.length, 2);
    assert.notEqual(saved[1].id, provisionalId);
    assert.equal(saved[1].provisional_id, provisionalId);
    assert.equal(saved[1].body, saved[0].body);
    assert.equal(saved[1].turn_id, 'turn');
  });
}

test('a fresh Claude SDK session flushes its accepted input as soon as the provider identity arrives', async () => {
  const project = { id: 'project' }, spec = { agent: 'claude', owner: 'gui', projectId: project.id, runtimeSessionId: 'runtime' };
  const saved = [], { rememberNativeInput, observeNativeMemory } = createShellEvents({ store: { projects: [project] },
    recordMemoryRound: (_project, _cwd, { entries }) => saved.push(...entries) });
  const text = 'First input of a fresh session';
  rememberNativeInput(spec, { text, clientMessageId: 'client' }, 'owner');
  const event = { transport: 'claude-sdk', receivedAtMs: 1700000000000, providerSessionId: null, turnId: 'turn' };
  observeNativeMemory(spec, { ...event, type: 'turn.started', payload: { origin: 'user', clientMessageId: 'client' } });
  observeNativeMemory(spec, { ...event, type: 'input.receipt', payload: { clientMessageId: 'client', status: 'queued' } });
  await Promise.resolve();
  assert.deepEqual(saved.map(row => [row.kind, row.provider_session_id, row.body]), [['owner_ask', null, text]]);
  observeNativeMemory(spec, { ...event, providerSessionId: 'provider', type: 'routing.updated', payload: { observed: { model: 'observed' } } });
  await Promise.resolve();
  assert.equal(saved[1].id, saved[0].id);
  assert.deepEqual([saved[1].kind, saved[1].provider_session_id, saved[1].body], ['session_input', 'provider', text]);
});
