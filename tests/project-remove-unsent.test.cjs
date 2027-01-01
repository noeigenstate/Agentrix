// Removing a project, or closing one of its panes, asks before words the owner wrote there and nobody has are lost, and names them; without any it goes at once.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { registerAppWorkspace, registerAppTerminal, createTypedDrafts, createHeldMessages } = require('../electron/app/application-ipc.cjs');
const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { registerWorkspaceIpc } = require('../electron/features/workspace/ipc.cjs');
const { registerTerminalIpc } = require('../electron/features/terminal/ipc.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createAgyRuntime } = require('../electron/features/agy-acp/index.cjs');
const { createRoomSend } = require('../electron/app/room-send.cjs');
const { translate } = require('../electron/i18n.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { recordEvents, fakeProcess } = require('./helpers/agy-runtime.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');
const { waitFor } = require('../scripts/wait.mjs');

function app(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-unsent-')), project = { id: 'p', name: 'x', terminals: [{ id: 'split' }] }, handlers = new Map();
  const f = { root, leaving: [], asked: [], removed: [], closed: [], restarted: [], answer: 0, justTyped: [], mail: [], sessions: new Map(),
    drafts: createTypedDrafts({ file: path.join(root, 'typed.json'), has: () => true, report: assert.fail }), storage: new Map(), reports: [],
    held: createHeldMessages({ file: path.join(root, 'held.json'), threadOf: () => null, has: () => true, report: assert.fail, setTimer() {} }) };
  t.after(async () => { for (const leave of f.leaving) await leave(); await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  f.roomHost = { hasWaitingMail: id => f.mail.includes(id) };
  f.sessionStorage = { getItem: key => f.storage.get(key) ?? null, setItem: (key, value) => { f.storage.set(key, value); }, removeItem: key => { f.storage.delete(key); } };
  f.answerPage = async code => new Function('sessionStorage', `return ${code}`)(f.sessionStorage);
  const words = (text, values) => translate('zh', text, values), findProject = () => project;
  const { confirmTerminalClose } = createCloseGuards({ sessions: f.sessions, findProject, getWindow() {}, t: words,
    dialog: { showMessageBox: async (_window, { detail }) => { f.asked.push(detail.split('\n').filter(line => !line.startsWith('项目文件会保留，'))); return { response: f.answer }; } } });
  const host = { registerWorkspaceIpc, registerTerminalIpc, confirmTerminalClose, findProject, t: words, sessions: f.sessions, typedDrafts: f.drafts, heldMessages: f.held, report: error => f.reports.push(error.message), fs,
    window: { webContents: { executeJavaScript: code => f.answerPage(code) } }, getEditorFile: () => f.editor ?? null, allowEditorClose: async () => f.leaveEditor(),
    nativeSessions: { draftPanes: () => f.justTyped, snapshot: id => f.router?.snapshot(id) }, get roomHost() { return f.roomHost; },
    disposeProjectTerminals() {}, previewResources: { closeProject() {} }, forgetBranch() {}, broadcast() {}, projectAccounts: { close() {} }, codexAccounts: { closeProject() {} },
    clearDispatchAccount() {}, store: { remove: id => f.removed.push(id), removeTerminal: id => f.closed.push(id), findTerminal: () => ({ project, record: {} }) }, nativeSpecs: new Map(), restorePlans: new Map(), startupErrors: new Map(),
    handoffFile: id => path.join(root, id), disposeTerminal() {}, startTerminal: id => f.restarted.push(id), send() {}, scheduleState() {} };
  const handle = (name, action) => handlers.set(name, action);
  registerAppWorkspace(host, handle);
  registerAppTerminal(host, { handle, listen() {} });
  f.asks = async items => { assert.equal(await f.close('split'), false); assert.deepEqual(f.asked.pop(), items); };
  f.remove = () => handlers.get('workspace:remove')('p');
  f.close = id => handlers.get('terminal:close')(id);
  f.restart = id => handlers.get('terminal:restart')(id);
  return f;
}
const box = (text, more) => ({ text, quote: null, revision: 1, ...more });
const lost = items => [`还没发出的内容会一起丢失：${items}。`];

test('an idle project goes without a question; words typed in any of its boxes, and messages that came back, are asked about by name', async t => {
  const f = app(t);
  f.drafts.keep('other', box('another project'));
  f.drafts.keep('p', box('  \n '));
  assert.equal(await f.remove(), true);
  assert.deepEqual([f.asked, f.removed.splice(0)], [[], ['p']]);
  f.drafts.keep('p', box('half a\n thought'));
  f.drafts.keep('split', box('', { returned: [{ id: 'r', text: 'x'.repeat(41), quote: null }] }));
  assert.equal(await f.remove(), false);
  assert.deepEqual([f.asked.pop(), f.removed], [lost(`“half a thought”、“${'x'.repeat(40)}…”`), []]);
  f.answer = 1;
  assert.equal(await f.remove(), true);
  assert.deepEqual(f.removed, ['p']);
});

test('unsaved text in the editor is asked about last, so a removal taken back keeps it', async t => {
  const f = app(t), order = [];
  f.drafts.keep('p', box('half a thought'));
  f.editor = { id: 'p', path: 'a.txt' };
  f.leaveEditor = () => { order.push(f.asked.length); return f.keeps !== true; };
  assert.equal(await f.remove(), false);
  assert.deepEqual([order, f.removed], [[], []]);
  Object.assign(f, { answer: 1, keeps: true });
  assert.equal(await f.remove(), false);
  assert.deepEqual([order, f.removed], [[2], []]);
  f.keeps = false;
  assert.equal(await f.remove(), true);
  assert.deepEqual([order, f.removed], [[2, 3], ['p']]);
});

test('words typed this moment, pictures alone, messages waiting for a member count too, and long lists are cut', async t => {
  const f = app(t), picture = { name: '11111111-1111-4111-8111-111111111111', data: 'data:image/png;base64,iVBORw0KGgo=' };
  const asks = async items => { assert.equal(await f.remove(), false); assert.deepEqual(f.asked.pop(), items); };
  f.justTyped = ['split'];
  await asks(lost('未发送的消息'));
  f.justTyped = []; f.mail = ['split'];
  await asks(lost('还没送到成员的消息'));
  f.mail = []; f.drafts.keep('p', box('', { pictures: [picture] }));
  await asks(lost('图片'));
  f.drafts.keep('p', box('one', { returned: ['two', 'three', 'four', 'five'].map(text => ({ id: text, text, quote: null })) }));
  await asks(lost('“one”、“two”、“three”、还有 2 条'));
});

test('closing one pane asks about the unsent words of that pane alone, in one question with what it stops; a pane without any closes at once', async t => {
  const f = app(t);
  f.drafts.keep('p', box('of the main pane'));
  f.mail = ['p'];
  assert.equal(await f.close('split'), true);
  assert.deepEqual([f.asked, f.closed.splice(0)], [[], ['split']]);
  f.drafts.keep('split', box('half a thought', { returned: [{ id: 'r', text: 'came back', quote: null }] }));
  assert.equal(await f.close('split'), false);
  assert.deepEqual([f.asked.pop(), f.closed], [lost('“half a thought”、“came back”'), []]);
  f.mail = ['split'];
  f.sessions.set('split', { projectId: 'p', status: 'shell', agent: 'claude' });
  assert.equal(await f.close('split'), false);
  assert.deepEqual(f.asked.pop(), ['所选终端内的 Claude Code 和其他运行中的命令会被结束。项目文件会保留。', ...lost('“half a thought”、“came back”、还没送到成员的消息')]);
  f.answer = 1;
  assert.equal(await f.close('split'), true);
  assert.deepEqual([f.closed, f.drafts.all().kept.map(([id]) => id)], [['split'], ['p']]);
});

test('restarting a pane keeps its unsent words, so it does not ask about them', async t => {
  const f = app(t);
  f.drafts.keep('split', box('half a thought'));
  assert.equal(await f.restart('split'), true);
  assert.deepEqual([f.asked, f.drafts.all().kept.length], [[], 1]);
});

// A conversation in the pane whose change of mode, and whose CLI, wait for the test.
async function conversation(t, f) {
  let runtime;
  const change = Promise.withResolvers(), sent = [], usage = { summary: () => ({}) };
  const provider = { facts: () => [], usage, route: () => ({ billing: 'api', refusal: null }), create(spec, emit) {
    runtime = spec.runtimeSessionId;
    const stream = createEventStream(spec, emit, Date.now), open = async () => { stream.provider('thread'); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'thread' }; };
    return { start: open, resume: open, status: () => ({ state: 'idle', requests: [] }), snapshot: () => stream.snapshot(), async close() {}, applyMode: () => change.promise,
      async send({ clientMessageId, text }) { sent.push(text); return { clientMessageId, status: 'consumed' }; } };
  } };
  const router = createRouter({ claude: provider, codex: provider, agy: provider, settings: { get: () => ({}) }, emit() {}, heldMessages: f.held,
    resolveSpec: (id, agent) => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: '/repo', runtimeSessionId: randomUUID() }) });
  f.leaving.push(() => router.close());
  await router.start('split', { agent: 'claude' });
  void router.applyMode('split');
  return { change, sent, router, write: (text, clientMessageId = randomUUID()) => router.send('split', runtime, { clientMessageId, text, images: [] }, 'owner') };
}

test('messages held while the model changes are asked about, each once, and still go out in order when the owner stays', async t => {
  const f = app(t), { change, sent, router, write } = await conversation(t, f), id = randomUUID();
  const answers = [write('first', id), write('second')];
  await f.asks(lost('“first”、“second”'));
  const resume = router.pauseTurns();
  await f.asks(lost('“first”、“second”'));
  assert.equal(await f.close('p'), true, 'another pane holds none');
  resume(); change.resolve();
  await Promise.all(answers);
  assert.deepEqual(sent, ['first', 'second']);
  assert.equal(await f.close('split'), true);
  assert.deepEqual(f.asked, []);
});

// The pane's conversation with its own runtime over a stand-in for the CLI.
async function lead(f, agent, runtime, permissions = 'ask') {
  const events = recordEvents(), none = { facts: () => [] };
  const router = f.router = createRouter({ claude: none, codex: none, agy: none, [agent]: runtime, settings: { get: () => ({}) }, emit: events.emit, heldMessages: f.held,
    resolveSpec: id => ({ owner: 'gui', kind: 'local', projectId: 'p', terminalId: id, agent, cwd: f.root, permissions, geminiDir: path.join(f.root, 'profile'),
      env: { PATH: '', CLAUDE_CONFIG_DIR: f.root, CODEX_HOME: f.root } }) });
  f.leaving.push(() => router.close());
  const { runtimeSessionId } = await router.start('split', { agent }), taken = new Set(['delivered', 'consumed']);
  return { router, events, runtimeSessionId,
    send: (text, images = [], clientMessageId = randomUUID(), source = 'owner') => router.send('split', runtimeSessionId, { clientMessageId, text, images }, source),
    taken: count => waitFor(() => new Set(events.all.filter(({ type, payload }) => type === 'input.receipt' && taken.has(payload.status))
      .map(({ payload }) => payload.clientMessageId)).size === count, `the CLI has ${count}`) };
}
const goesAtOnce = async (f, why) => { assert.equal(await f.close('split'), true, why); assert.deepEqual(f.asked, []); };

test('Antigravity: a message sent while an approval is open is asked about until it is taken; a notice of the app never is', { timeout: 30_000 }, async t => {
  const f = app(t), cli = await lead(f, 'agy', createAgyRuntime({ dataDir: f.root, resolveExecutable: () => 'fake-agy', spawnProcess: fakeProcess(path.join(f.root, 'wire.jsonl'), 'owner') }));
  const opened = cli.events.wait(event => event.type === 'request.opened');
  await cli.send('ALLOW');
  const { requestId } = (await opened).payload;
  await goesAtOnce(f, 'the CLI has the message it works on');
  await cli.send('a notice', [], undefined, 'system');
  await goesAtOnce(f, 'only a notice waits');
  await cli.send('OK');
  await f.asks(lost('“OK”'));
  await cli.router.answer('split', cli.runtimeSessionId, requestId, { decision: 'allow' });
  await cli.taken(3);
  await goesAtOnce(f, 'nothing waits any more');
});

// A Codex app-server whose turns end when the test says so. Its review and compaction take no message.
function codexPeer() {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() }), write = value => child.stdout.write(JSON.stringify(value) + '\n');
  const notify = (method, params) => write({ method, params: { threadId: 'thread', ...params } });
  let turn = null, count = 0;
  const begin = kind => { turn = { id: `turn-${++count}`, kind }; return { turn: { id: turn.id, status: 'inProgress', items: [] }, reviewThreadId: 'thread' }; };
  const answers = { initialize: () => ({ userAgent: 'codex/0.180.0' }), 'account/read': () => ({ account: null }),
    'thread/start': () => ({ thread: { id: 'thread', status: { type: 'idle' } }, model: 'model-a', reasoningEffort: 'medium',
      sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' }),
    'review/start': () => begin('review'), 'thread/compact/start': () => { begin('compact'); return {}; }, 'turn/start': () => begin('regular') };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const line of String(bytes).trim().split('\n')) {
      const { id, method, params = {} } = JSON.parse(line);
      if (id === undefined) continue;
      if (/^(?:thread|turn)\//.test(method) && method !== 'thread/start' && !params.threadId) { write({ id, error: { code: -32602, message: 'missing threadId' } }); continue; }
      write({ id, result: answers[method]?.(params) ?? {} });
      if (/start$/.test(method) && turn) notify('turn/started', { turn: { id: turn.id, rootTurnId: turn.id } });
      if (method === 'turn/start') notify('item/completed', { turnId: turn.id, item: { type: 'userMessage', id: 'item', clientId: params.clientUserMessageId, content: params.input } });
    }
    done();
  } });
  return { child, end() { const { id } = turn; turn = null; notify('turn/completed', { turn: { id, rootTurnId: id, status: 'completed', items: [] } }); } };
}
for (const command of ['/review', '/compact']) test(`Codex: a message sent during ${command} is asked about until it is taken`, async t => {
  const f = app(t), peer = codexPeer();
  const cli = await lead(f, 'codex', createCodexRuntime({ optionsHome: f.root, resolveExecutable: async () => 'fake-only', spawnProcess: () => peer.child, stopChild: async () => {} }), 'full');
  await cli.send(command);
  await goesAtOnce(f, 'Codex has the command');
  await cli.send('and the tests');
  await f.asks(lost('“and the tests”'));
  const taken = cli.events.wait(({ type, payload }) => type === 'input.receipt' && payload.status === 'consumed' && payload.clientMessageId !== undefined);
  peer.end(); await taken;
  await goesAtOnce(f, 'Codex has the message');
});

// A Claude session on a saved key whose first message runs: the key goes, so what comes next waits for the turn's end or for the new query.
async function claude(f) {
  const fake = fakeSdk({ auto: false }), { query } = fake.sdk, gate = Promise.withResolvers();
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() };
  fake.sdk.query = input => ({ ...query(input), async initializationResult() {
    if (fake.calls.length > 1) await gate.promise;
    return { account: { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' } };
  } });
  const reads = async count => {
    await waitFor(() => fake.inputs.length === count, 'the message is given');
    const { uuid } = fake.inputs.at(-1), read = cli.events.wait(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === uuid && payload.status === 'consumed');
    fake.emit({ type: 'assistant', uuid: randomUUID(), user_message_uuid: uuid, message: { id: randomUUID(), content: [{ type: 'text', text: 'on it' }] } });
    await read;
  };
  const runtime = createClaudeRuntime({ directory: path.join(f.root, 'data'), safeStorage, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'offline-only' });
  runtime.credentials.save('sk-ant-offline-account-not-real');
  const cli = await lead(f, 'claude', runtime), first = randomUUID();
  f.leaving.unshift(() => gate.resolve());
  await cli.send('first', [], first);
  await reads(1);
  return { ...cli, fake, reads, open: gate.resolve, changeKey: () => runtime.credentials.save('sk-ant-another-offline-key-not-real'),
    end: () => fake.emit({ type: 'result', uuid: randomUUID(), user_message_uuids: [first], subtype: 'success', terminal_reason: 'completed',
      queued_turn_count: 0, total_cost_usd: 0, modelUsage: {} }) };
}
const picture = length => `data:image/png;base64,${'A'.repeat(length)}`;

test('Claude: what waits for the turn to end is asked about whole, also a large picture and a text the store let go of', { timeout: 30_000 }, async t => {
  const f = app(t), cli = await claude(f);
  await goesAtOnce(f, 'Claude has the first message');
  cli.changeKey();
  await cli.send('the oldest'); await cli.send('', [picture(1_200_000)]);
  await f.asks(lost('“the oldest”、图片'));
  for (let i = 0; i < 6; i++) await cli.send('', [picture(900_000)]);
  await f.asks(lost('“the oldest”、图片、图片、还有 5 条'));
});

test('Claude: a message that waits for a new start after a key change is asked about until Claude has it', { timeout: 30_000 }, async t => {
  const f = app(t), cli = await claude(f);
  cli.end();
  await waitFor(() => cli.router.snapshot('split').state === 'idle', 'the first turn ends');
  cli.changeKey();
  const second = cli.send('second');
  await waitFor(() => cli.fake.calls.length === 2, 'the new start is under way');
  await f.asks(lost('“second”'));
  cli.open(); await second;
  await cli.reads(2);
  await goesAtOnce(f, 'Claude has it');
});

test('a message for a busy member is asked about by its words, once with the lead’s copy of it', async t => {
  const f = app(t), blockedBy = { seat: 'review', name: '审查' }, id = randomUUID(), clientMessageId = randomUUID();
  const room = { project: { id: 'p', kind: 'local' }, terminalId: 'split', segmentId: 's', conductor: true, leadSeat: 'lead', runs: [],
    roles: [{ id: 'dev', name: 'Dev', agent: 'claude', access: 'all', presence: { state: 'online' } }] };
  const mail = f.roomHost = createRoomSend({ scope: () => room, record: async () => true, report() {}, scheduleTimer: () => ({}),
    pendingDirectory: path.join(f.root, 'mail'), launch: async () => ({ blockedBy }) });
  f.leaving.push(() => mail.dispose());
  const { deliveries: [first] } = await mail.send('p', 'split', { messageId: id, text: 'look at the log', targets: [{ seat: 'dev' }] });
  assert.equal(first.status, 'queued');
  await f.asks(lost('“look at the log”'));
  const { change, write } = await conversation(t, f), held = write('look at the log', clientMessageId);
  f.storage.set('agentrix:drafts:split', JSON.stringify({ box: { text: '', images: [] }, unsent: [], sends: [{ messageId: clientMessageId, roomId: id }] }));
  await f.asks(lost('“look at the log”'));
  change.resolve(); await held;
});

test('a page that hangs holds an idle pane open for a second at most', { timeout: 20_000 }, async t => {
  const f = app(t), asked = Promise.withResolvers();
  f.answerPage = () => { asked.resolve(); return new Promise(() => {}); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = f.close('split');
  await asked.promise;
  t.mock.timers.tick(1000);
  assert.equal(await closing, true);
});

test('a message or command an update saved and nobody has yet is asked about, once also when it is back among the unsent ones', async t => {
  const f = app(t), row = (id, text, more) => ({ terminalId: 'split', command: false, message: { clientMessageId: id, text, images: [] }, ...more });
  f.held.keep(row('a', 'go on')); f.held.keep(row('b', 'npm test', { command: true })); f.held.keep(row('c', 'elsewhere', { terminalId: 'p' }));
  await f.asks(lost('“go on”、“!npm test”'));
  f.drafts.keep('split', box('', { returned: [{ id: 'a', text: 'go on', quote: null }] }));
  await f.asks(lost('“go on”、“!npm test”'));
  assert.equal(await f.remove(), false);
  assert.deepEqual(f.asked.pop(), lost('“elsewhere”、“go on”、“!npm test”'));
});

test('a box that holds only a quote is asked about', async t => {
  const f = app(t);
  f.drafts.keep('split', box('', { quote: { who: 'Claude', excerpt: 'the plan' } }));
  await f.asks(lost('引用'));
});

test('what the page keeps to itself, a refused command and a text too long for main, is named beside the kept words, each once', async t => {
  const f = app(t), nativeSession = { typedDrafts: async () => ({ ok: true, value: structuredClone(f.drafts.all()) }), keepTyped: (...args) => f.drafts.keep(...structuredClone(args)) };
  stubGlobals(t, { window: Object.assign(new EventTarget(), { sessionStorage: f.sessionStorage, agentrix: { nativeSession } }) });
  const hooks = { ...require('react'), useCallback: run => run, useEffect: run => { run(); }, useRef: current => ({ current }), useState: value => [value, () => {}] };
  const page = rendererLoader({ react: hooks, './native-store.ts': { resolveSwitch: () => null, useNativeEntry: () => undefined, takeHandoff: () => null } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/native-session/draft-handoff.ts');
  page.useHandoff('split', null, null);
  const refuse = text => page.answerSend(page.sendOut('split', 'run', { ...page.blankDraft(), text }), '', 'refused', 'input_rejected');
  refuse('!npm test');
  await f.asks(lost('“!npm test”'));
  refuse('came back');
  page.setAside('split', [{ ...page.blankDraft(), text: 'y'.repeat(100_001) }]);
  page.writeBox('split', { text: 'half a thought', quote: { who: 'Claude', excerpt: 'the plan' } });
  await waitFor(() => f.drafts.all().kept.length, 'main hears of the drafts');
  assert.deepEqual(f.drafts.all().kept.map(([, { text, returned }]) => [text, returned.map(draft => draft.text)]), [['half a thought', ['came back']]], 'all main has');
  await f.asks(lost(`“half a thought”、“came back”、“!npm test”、还有 1 条`));
  for (const { id } of [...page.draftsOf('split').unsent]) page.takeOut('split', id);
  page.emptyBox('split');
  assert.equal(await f.close('split'), true, 'an emptied pane goes at once');
});

test('a page that cannot answer is logged, and what main knows is still asked about', async t => {
  const f = app(t);
  f.answerPage = async () => { throw new Error('page gone'); };
  f.drafts.keep('split', box('half a thought'));
  await f.asks(lost('“half a thought”'));
  assert.deepEqual(f.reports, ['page gone']);
});
