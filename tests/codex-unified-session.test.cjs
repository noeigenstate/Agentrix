require('./fixtures/team-isolation.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { accountConnection } = require('../electron/features/codex-app-server/account.cjs');
const { readCodexAccount } = require('../electron/features/agents/codex-account-usage.cjs');
const { modelRow } = require('../electron/features/routing/model-catalog.cjs');
const { updateBootstrapMode } = require('../electron/features/terminal-events/bootstrap-file.cjs');

const until = async (check, what, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.fail('timeout: ' + what);
};
// `close` ends what still uses the folder before it goes.
function tempDir(t, close) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-unified-'));
  t.after(async () => { try { await close(); } finally { await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } });
  return root;
}

function fixture(t, { models = [], history = () => ({ data: [], nextCursor: null }), ...options } = {}) {
  const root = tempDir(t, () => session.close()), wire = [], replies = {}, events = [], peers = [], bootstrapFile = path.join(root, 'lead.json');
  updateBootstrapMode(bootstrapFile, false);
  let turn = 0;
  const answers = {
    initialize: () => ({ userAgent: 'codex/0.180.0' }), 'model/list': () => ({ data: models, nextCursor: null }),
    'thread/turns/list': history, 'turn/start': () => ({ turn: { id: 'turn-' + ++turn, status: 'inProgress', items: [] } }),
  };
  const thread = p => ({ thread: { id: p.threadId || 'thread', turns: [], status: { type: 'idle' } }, cwd: root, model: p.model || 'model-a',
    reasoningEffort: p.config?.model_reasoning_effort || 'medium', serviceTier: 'default', sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' });
  answers['thread/start'] = answers['thread/resume'] = thread;
  function spawnProcess() {
    const child = new EventEmitter(), write = value => child.stdout.write(JSON.stringify(value) + '\n');
    Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
    child.kill = () => { child.exitCode = 0; child.emit('exit', 0); child.emit('close', 0); };
    child.notify = (method, params) => write({ method, params: { threadId: 'thread', turnId: 'turn-' + turn, ...params } });
    child.ask = (id, params, kind = 'commandExecution') => write({ id, method: `item/${kind}/requestApproval`, params: { threadId: 'thread', turnId: 'turn-' + turn, itemId: 'step', ...params } });
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      for (const line of String(bytes).trim().split('\n')) {
        const { id, method, params = {}, result } = JSON.parse(line);
        if (id === undefined) continue;
        if (!method) { replies[id] = result; continue; }
        wire.push({ method, params });
        const probe = ['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params.threadId;
        queueMicrotask(() => write(probe ? { id, error: { code: -32602, message: 'missing threadId' } } : { id, result: answers[method]?.(params) ?? {} }));
      }
      done();
    } });
    peers.push(child); return child;
  }
  const session = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess }).create({ owner: 'gui', projectId: 'p', terminalId: 't', cwd: root,
    bootstrapFile, model: 'model-a', fast: false, env: { CODEX_HOME: root, PATH: '' }, ...options }, event => events.push(event));
  const last = method => wire.findLast(row => row.method === method)?.params;
  const endTurn = async () => {
    peers.at(-1).notify('turn/completed', { turn: { id: 'turn-' + turn, status: 'completed', items: [] } });
    await until(() => session.snapshot().state === 'idle', 'turn end');
  };
  const state = async (value, what) => { await until(() => session.snapshot().state === value, what ?? value); };
  return { root, session, wire, replies, events, peers, last, endTurn, state, mode: on => updateBootstrapMode(bootstrapFile, on) };
}

test("the depth 'default' is never sent to Codex, and no reported depth counts against it", async t => {
  const f = fixture(t, { effort: 'default' });
  await f.session.start();
  assert.equal(Object.hasOwn(f.last('thread/start').config, 'model_reasoning_effort'), false);
  await f.session.send({ clientMessageId: 'one', text: 'hello' });
  assert.equal(f.last('turn/start').effort, null);
  await f.endTurn();
  await f.session.applyRouting({ model: 'model-b', effort: 'default', fast: false });
  assert.deepEqual(f.last('thread/settings/update'), { threadId: 'thread', model: 'model-b', serviceTier: 'default' });
  f.peers[0].notify('thread/settings/updated', { turnId: undefined, threadSettings: { model: 'model-b', effort: 'medium', serviceTier: 'default' } });
  await until(() => f.events.findLast(row => row.type === 'routing.updated').payload.effective.effort === 'medium', 'reported depth');
  const updates = f.wire.filter(row => row.method === 'thread/settings/update').length;
  await f.session.applyRouting({ model: 'model-b', effort: 'default', fast: false });
  assert.equal(f.wire.filter(row => row.method === 'thread/settings/update').length, updates, 'the same seat is not set again');
  assert.ok(f.events.filter(row => row.type === 'routing.updated').every(row => row.payload.reason === null));
  assert.ok(!JSON.stringify(f.wire).includes('"effort":"default"'));
});

test('the model list tells a model without depths from one whose depths Codex did not name', async t => {
  const f = fixture(t, { models: [{ model: 'gpt-6.2-none', supportedReasoningEfforts: [] }, { model: 'gpt-6.2-silent' }] });
  await f.session.start();
  const [none, silent] = (await f.session.models()).map(row => modelRow(row));
  assert.deepEqual([none.efforts, none.effortsReason], [['default'], undefined]);
  assert.equal(silent.effortsReason, 'unknown');
});

test('a message sent while helpers run in the background reaches the open session, and the switched mode waits for them', async t => {
  const f = fixture(t);
  await f.session.start();
  await f.session.send({ clientMessageId: 'task', text: 'a long task' });
  f.peers[0].notify('item/started', { item: { id: 'helper', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child' } });
  await until(() => f.session.activity().count === 1, 'helper');
  await f.endTurn();
  f.mode(true);
  await f.session.send({ clientMessageId: 'more', text: 'how is it going?' });
  await f.endTurn();
  await f.session.send({ clientMessageId: 'shell', text: '/compact' });
  assert.deepEqual([f.peers.length, f.peers[0].exitCode, f.session.activity().count], [1, null, 1], 'the helper and its process go on');
  f.peers[0].notify('item/started', { item: { id: 'ended', type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child' } });
  await until(() => f.session.activity().count === 0, 'helper end');
  await f.session.send({ clientMessageId: 'after', text: 'go on' });
  assert.deepEqual([f.peers.length, f.last('thread/resume').config['agents.max_depth']], [2, 0], 'the next message runs in the new mode');
});

const helperStep = { item: { id: 'helper', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: '/root/fix_tests' } };
const CHILD = { threadId: 'child', turnId: 'its-own', command: 'npm test' };
async function withHelper(t, permissions = 'config') {
  const f = fixture(t, { permissions });
  await f.session.start(); await f.session.send({ clientMessageId: 'task', text: 'a task' });
  const [peer] = f.peers; peer.notify('item/started', helperStep);
  await until(() => f.session.activity().count === 1, 'helper');
  return { ...f, peer, cards: () => f.session.snapshot().requests };
}

test('a helper’s card outlives the lead’s turn: the session waits and is not freed, and rests again once it is answered', async t => {
  const f = await withHelper(t);
  f.peer.ask(101, CHILD); await f.state('waiting', 'card in the turn');
  f.peer.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed', items: [] } });
  await until(() => f.events.some(row => row.type === 'turn.completed'), 'turn end');
  assert.deepEqual([f.session.snapshot().state, f.cards().map(card => card.asker), f.session.parkable()], ['waiting', ['fix tests'], { ok: false, reason: 'open_request' }]);
  f.session.answer(f.cards()[0].requestId, { decision: 'allow' });
  assert.equal(f.session.snapshot().state, 'idle');
  f.peer.ask(102, CHILD); await f.state('waiting', 'card while idle');
  await f.session.send({ clientMessageId: 'more', text: 'go on' });
  assert.deepEqual([f.session.snapshot().state, f.cards().length], ['waiting', 1], 'a message still goes through, and the card stays');
  f.peer.notify('serverRequest/resolved', { threadId: 'child', requestId: 102 }); await f.state('running', 'settled by Codex');
  await f.endTurn();
  assert.deepEqual([f.replies[101], f.cards()], [{ decision: 'accept' }, []]);
});

test('a helper’s card while the lead is idle ends with Stop, a new seat or the helper itself, and never leaves the session waiting', async t => {
  const f = await withHelper(t); await f.endTurn();
  f.peer.ask(101, CHILD); await f.state('waiting');
  await f.session.interrupt();
  assert.deepEqual([f.session.snapshot().state, f.cards()], ['idle', []]);
  f.peer.ask(102, CHILD); await until(() => f.replies[102], 'refused after the stop');
  assert.deepEqual([f.replies[101], f.replies[102], f.session.snapshot().state], [{ decision: 'cancel' }, { decision: 'cancel' }, 'idle']);
  await f.session.send({ clientMessageId: 'next', text: 'next' }); await f.endTurn();
  f.peer.ask(103, CHILD); await f.state('waiting');
  f.peer.notify('thread/closed', { threadId: 'child' }); await f.state('idle', 'the helper ended');
  f.peer.ask(104, CHILD); await until(() => f.replies[104], 'declined once it ended');
  assert.deepEqual([f.replies[103], f.replies[104], f.session.snapshot().state], [{ decision: 'decline' }, { decision: 'decline' }, 'idle']);
  f.peer.notify('turn/started', { threadId: 'child', turn: { id: 'its-next' } });
  f.peer.ask(105, CHILD); await f.state('waiting', 'its next turn');
  await f.session.applyRouting({ model: 'model-b', effort: 'medium', fast: false });
  assert.deepEqual([f.session.snapshot().state, f.cards(), f.replies[105]], ['idle', [], { decision: 'cancel' }]);
});

test('a new seat refuses what was open; a helper still running is asked for as usual, during the change too, and Stop refuses it', async t => {
  const f = await withHelper(t);
  f.peer.ask(101, CHILD); await f.state('waiting');
  const change = f.session.applyRouting({ model: 'model-b', effort: 'medium', fast: false });
  await until(() => f.last('turn/interrupt'), 'the turn is stopped');
  f.peer.ask(102, CHILD); await until(() => f.cards().length === 1, 'asked during the change');
  f.peer.ask(103, { command: 'npm test' }); await until(() => 103 in f.replies, 'the lead’s own is refused');
  f.peer.notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted', items: [] } });
  await change;
  f.peer.ask(104, CHILD); await until(() => f.cards().length === 2, 'asked after the change');
  assert.deepEqual([f.replies[101], f.replies[102], f.replies[104], f.session.snapshot().state], [{ decision: 'cancel' }, undefined, undefined, 'waiting']);
  await f.session.interrupt();
  f.peer.ask(105, CHILD); await until(() => f.replies[105], 'refused after Stop');
  assert.deepEqual([f.replies[102], f.replies[105], f.cards(), f.session.snapshot().state], [{ decision: 'cancel' }, { decision: 'cancel' }, [], 'idle']);
});

test('a request that arrives once closing began gets its one refusal and opens no card', async t => {
  const f = await withHelper(t);
  f.peer.ask(101, { command: 'open before' }); await f.state('waiting');
  const closing = f.session.close();
  f.peer.ask(102, { command: 'late' }); f.peer.ask(103, CHILD); f.peer.ask(104, {}, 'permissions');
  await closing;
  assert.deepEqual(f.replies, { 101: { decision: 'cancel' }, 102: { decision: 'cancel' }, 103: { decision: 'cancel' }, 104: { permissions: {}, scope: 'turn' } });
  assert.deepEqual([f.events.filter(row => row.type === 'request.opened').length, f.cards(), f.session.snapshot().state], [1, [], 'stopped']);
});

test('a card names the working folder only when it is not the session’s', async t => {
  const f = await withHelper(t), elsewhere = path.join(os.tmpdir(), 'agx-elsewhere');
  f.peer.ask(101, { command: 'ls', cwd: f.root }); f.peer.ask(102, { command: 'ls', cwd: elsewhere });
  await until(() => f.cards().length === 2, 'cards');
  assert.deepEqual(f.cards().map(card => [card.facts, card.preview]), [[undefined, 'ls'], [[`工作文件夹：${elsewhere}`], 'ls']]);
});

test('with full permissions a helper is not held up; a change card names its files, the lead’s and a helper’s', async t => {
  const full = await withHelper(t, 'full');
  full.peer.ask(101, CHILD); await until(() => full.replies[101], 'answer');
  assert.deepEqual([full.replies[101], full.cards()], [{ decision: 'accept' }, []]);
  const f = await withHelper(t), change = (path, where) => f.peer.notify('item/started', { ...where, item: { id: 'step', type: 'fileChange', changes: [{ path, kind: { type: 'update' } }] } });
  change('src/lead.js'); change('src/helper.js', { threadId: 'child', turnId: 'its-own' });
  f.peer.ask(102, {}, 'fileChange'); f.peer.ask(103, { threadId: 'child', turnId: 'its-own' }, 'fileChange');
  await until(() => f.cards().length === 2, 'cards');
  assert.deepEqual(f.cards().map(card => card.preview), ['src/lead.js', 'src/helper.js']);
});

test('a turn refused for a project’s spending limit raises the limit notice', async t => {
  const f = fixture(t); await f.session.start(); await f.session.send({ clientMessageId: 'one', text: 'hello' });
  f.peers[0].notify('turn/completed', { turn: { id: 'turn-1', status: 'failed', items: [], error: { message: 'x', codexErrorInfo: 'projectSpendLimitExceeded' } } });
  await f.state('idle');
  const limits = f.events.findLast(row => row.type === 'limits.updated').payload;
  assert.deepEqual([limits.notice?.code, limits.providerStatus], ['spend_limit', 'rejected']);
});

test('replayed steps, on resume and paged in later, hide this session’s keys', async t => {
  const secret = 'synthetic-secret-value', step = { type: 'mcpToolCall', server: 'docs', tool: 'find', status: 'completed', arguments: { key: secret } };
  const turn = id => ({ id, status: 'completed', items: [{ id: 'step-' + id, ...step }] });
  const f = fixture(t, { env: { DOCS_API_KEY: secret, PATH: '' }, providerSessionId: 'thread', initialReplayLimit: 1,
    history: ({ cursor }) => cursor ? { data: [turn('old')], nextCursor: null } : { data: [turn('new')], nextCursor: 'older' } });
  await f.session.resume();
  const older = await f.session.loadOlderHistory({ cursor: f.session.historyCursor() });
  const shown = [f.events.find(row => row.itemId === 'step-new'), older.events.find(row => row.itemId === 'step-old')];
  assert.deepEqual(shown.map(row => row.payload.content.arguments), [{ key: '<secret>' }, { key: '<secret>' }]);
});

test('Bedrock and Google Cloud accounts are signed in; an unnamed kind stays unknown', async () => {
  const kind = type => accountConnection({ account: { type } }, 1).kind;
  assert.deepEqual(['amazonBedrock', 'gcp', 'apiKey', 'chatgpt', 'later'].map(kind), ['api', 'api', 'api', 'subscription', 'unknown']);
  assert.ok(accountConnection({ account: { type: 'gcp' } }, 1).scopeId);
  // The account pane's own reader says the same.
  const read = type => readCodexAccount({ executable: 'fake-only', cwd: os.tmpdir(), stop: async () => {}, launch() {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin = new Writable({ write(bytes, _encoding, done) {
      const { id, method } = JSON.parse(bytes);
      if (id) child.stdout.write(JSON.stringify({ id, result: method === 'account/read' ? { account: { type } } : {} }) + '\n');
      done();
    } });
    return child;
  } });
  const kinds = await Promise.all(['amazonBedrock', 'gcp', 'later'].map(read));
  assert.deepEqual(kinds.map(value => value.connection.kind), ['api', 'api', 'unknown']);
});

test("only the owner's session asks Codex for its question tool", async t => {
  const flag = 'features.default_mode_request_user_input', owner = fixture(t), role = fixture(t, { owner: 'dispatch', bootstrapFile: undefined });
  await owner.session.start(); await role.session.start().catch(() => {});
  assert.equal(owner.last('thread/start').config[flag], true);
  assert.equal(Object.hasOwn(role.last('thread/start').config, flag), false);
});

test('real Codex opens a question card in an ordinary turn: the answer, a refusal and Stop all work, and an unknown switch is harmless', {
  skip: !process.env.AGENTRIX_REAL_CODEX && 'set AGENTRIX_REAL_CODEX to a Codex program (0.174 or later)', timeout: 60000,
}, async t => {
  const root = tempDir(t, async () => {
    await session.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }), home = path.join(root, 'home'), cwd = path.join(root, 'project'), bodies = [], events = [], heard = [];
  fs.mkdirSync(home); fs.mkdirSync(cwd);
  const server = http.createServer((request, response) => {
    let text = ''; request.on('data', data => { text += data; }); request.on('end', () => {
      if (request.method !== 'POST') return response.writeHead(404).end();
      const body = JSON.parse(text); bodies.push(body);
      const id = 'resp_' + bodies.length, asks = body.input.at(-1).type === 'message' && JSON.stringify(body.input.at(-1)).includes('ASK');
      const args = JSON.stringify({ questions: [{ id: 'color', header: 'Color', question: 'Which color?',
        options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cold' }] }] });
      const item = asks ? { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, name: 'request_user_input', arguments: args }
        : { type: 'message', role: 'assistant', id: 'msg_' + id, content: [{ type: 'output_text', text: 'DONE' }] };
      const frames = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id, output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
      response.writeHead(200, { 'content-type': 'text/event-stream' }).end(frames.map(row => `event: ${row.type}\ndata: ${JSON.stringify(row)}\n\n`).join(''));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(path.join(home, 'config.toml'), `model="gpt-6.1-sol"\nmodel_provider="local"\nchatgpt_base_url="${url}"\n[analytics]\nenabled=false\n`
    + `[model_providers.local]\nname="Local"\nbase_url="${url}/v1"\nwire_api="responses"\nenv_key="STANDIN_API_KEY"\n`);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT)$/i.test(key)));
  // Every address but the stand-in goes to a closed local port.
  Object.assign(env, { CODEX_HOME: home, HOME: home, USERPROFILE: home, TEMP: root, TMP: root, STANDIN_API_KEY: 'offline-test-key',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1' });
  const spawnProcess = (file, args, options) => {
    const child = spawn(file, args, options), write = child.stdin.write.bind(child.stdin);
    // A Codex that does not know a switch gets it like this one.
    child.stdin.write = (data, ...rest) => write(String(data).replace('"features.default_mode_request_user_input":true', '$&,"features.agentrix_no_such_switch":true'), ...rest);
    child.stdout.on('data', data => heard.push(String(data)));
    return child;
  };
  const session = createCodexRuntime({ resolveExecutable: async () => process.env.AGENTRIX_REAL_CODEX, spawnProcess })
    .create({ owner: 'gui', projectId: 'p', terminalId: 't', cwd, env }, event => events.push(event));
  await session.start();
  const ask = async id => {
    await session.send({ clientMessageId: id, text: 'ASK ' + id });
    await until(() => session.snapshot().requests.length === 1, 'card ' + id);
    return session.snapshot().requests[0];
  };
  const idle = id => until(() => session.snapshot().state === 'idle', 'idle ' + id);
  const output = () => JSON.stringify(bodies.at(-1).input.findLast(item => item.type === 'function_call_output'));

  const first = await ask('answered');
  assert.deepEqual([first.kind, first.questions[0].question, first.questions[0].options[1].label], ['question', 'Which color?', 'Blue']);
  await session.answer(first.requestId, { answers: { color: 'Blue' } }); await idle('answered');
  assert.match(output(), /Blue/);
  await session.answer((await ask('refused')).requestId, { decision: 'deny' }); await idle('refused');
  const refused = output();
  assert.match(refused, /answers/); assert.doesNotMatch(refused, /Blue|Red/);
  await ask('stopped'); await session.interrupt(); await idle('stopped');
  assert.deepEqual([events.findLast(row => row.type === 'turn.completed').payload.status, session.snapshot().requests], ['interrupted', []]);
  await session.send({ clientMessageId: 'after', text: 'hello' }); await idle('after');
  assert.equal(events.findLast(row => row.type === 'turn.completed').payload.status, 'completed');
  assert.match(heard.join(''), /agentrix_no_such_switch` is ignored/);
  assert.ok(!events.some(row => ['error', 'session.notice'].includes(row.type)), "Codex's warnings about the switches do not reach the owner");
});
