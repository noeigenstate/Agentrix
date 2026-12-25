const { test, resources, removeTree, codexReadDelayEnv } = require('./fixtures/codex-app-server-lifecycle.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime, replaceContextCwd, releaseTurnInputs } = require('../electron/features/codex-app-server/index.cjs');
const { createRpc, MAX_FRAME } = require('../electron/features/codex-app-server/codex-rpc.cjs');
const { mergeLimits, tokenUsage } = require('../electron/features/codex-app-server/account.cjs');
const { createEvents } = require('../electron/features/codex-app-server/events.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { createShellEvents } = require('../electron/features/terminal-events/shell-events.cjs');
const { createTurnActivity } = require('../electron/features/terminal-events/turn-activity.cjs');
const { PromptQueue } = require('../electron/prompt-queue.cjs');
const { CompletionWork } = require('../electron/completion-work.cjs');

function memoryServer(reply) {
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  const send = message => child.stdout.write(JSON.stringify(message) + '\n');
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    const message = JSON.parse(chunk.toString());
    if (message.id != null) queueMicrotask(() => reply(message, send));
    callback();
  } });
  return child;
}

const picture = 'data:image/png;base64,AA==';
async function ownerPane(t, history = [], onRequest) {
  const spec = { agent: 'codex', owner: 'gui', projectId: 'p', terminalId: 't', providerSessionId: 'thread', cwd: os.tmpdir(), env: { CODEX_HOME: os.tmpdir() } };
  const sent = new Map(), events = [], project = { id: 'p' };
  const child = memoryServer(({ id, method, params }, send) => {
    if (onRequest?.({ id, method, params }, send, child)) return;
    if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.166.0' } });
    if (!params.threadId) return send({ id, error: { code: -32602 } });
    if (method === 'thread/resume') return send({ id, result: { thread: { id: 'thread' }, sandbox: { type: 'dangerFullAccess' } } });
    if (method === 'thread/turns/list') return send({ id, result: { data: [{ id: 'old', items: history }] } });
    if (params.input) {
      sent.set(params.clientUserMessageId, params.input);
      if (params.clientUserMessageId.startsWith('refused')) return send({ id, error: { code: -32000 } });
      if (params.clientUserMessageId === 'echo-before-loss') {
        send({ method: 'item/completed', params: { turnId: params.expectedTurnId, item: { type: 'userMessage', id: 'accepted', content: params.input } } });
        return child.stdout.end();
      }
      return send({ id, result: method === 'turn/steer' ? { turnId: params.expectedTurnId } : { turn: { id: 'turn' } } });
    }
    send({ id, result: {} });
  });
  let armed = false, alerts = 0;
  const log = [], diagnosticLog = { record: entry => log.push(entry) };
  const host = { diagnosticLog, sessions: new Map(), nativeSpecs: new Map([['t', spec]]), PromptQueue, CompletionWork, ActionLog: class {}, ConversationLog: class {},
    store: { findTerminal: () => ({ project }), setRestore() {}, expectCompletion: (_, value = true) => { armed = value; },
      complete() { if (!armed) return false; armed = false; return true; } },
    notifyCompletion() { alerts++; }, createNativeUsage: () => ({ apply() {} }), bindDispatchInbox() {}, scheduleState() {}, broadcast() {}, summarizeTask() {}, async scrubProjectSkills() {} };
  Object.assign(host, createTurnActivity(host), createShellEvents(host));
  const codex = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const router = createRouter({ codex, diagnosticLog, claude: { facts: () => [] }, settings: { get: () => ({}) }, resolveSpec: () => spec, emit: event => events.push(event),
    changed: (id, event) => { if (event) host.structuredEvent(id, event); }, rememberNativeInput: host.rememberNativeInput });
  t.after(() => router.close());
  const { runtimeSessionId } = await router.start('t', { agent: 'codex', resume: true });
  const notify = (method, params) => child.stdout.write(JSON.stringify({ method, params: { turnId: 'turn', ...params } }) + '\n');
  return { events, pane: host.sessions.get('t'), alerts: () => alerts, snapshot: () => router.snapshot('t').events,
    log, notify, resumeTask: beforeSend => router.continueInterrupted('t', runtimeSessionId, beforeSend),
    send: (clientMessageId, text, images, source = 'owner') => router.send('t', runtimeSessionId, { clientMessageId, text, images }, source),
    echo(key, clientId) {
      for (const method of ['item/started', 'item/completed']) notify(method, { item: { type: 'userMessage', id: 'item-' + key, clientId, content: sent.get(key) } });
    },
    end: () => notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }) };
}

for (const mode of ['confirmed', 'unconfirmed', 'automatic']) test(`a broken pipe after a ${mode} input disconnects once without replay`, async t => {
  let writes = 0;
  const f = await ownerPane(t, [], ({ id, method, params }, send, child) => {
    if (params.itemsView === 'notLoaded') return send({ id, result: { data: [{ id: 'previous', status: 'interrupted' }] } });
    if (method !== 'turn/start' || !params.threadId) return;
    ++writes;
    if (mode === 'confirmed') send({ id, result: { turn: { id: 'turn' } } });
    child.stdin.emit('error', Object.assign(new Error('pipe'), { code: mode === 'automatic' ? 'ECONNRESET' : 'EPIPE' }));
    child.exitCode = 5; child.emit('exit', 5); child.emit('close', 5);
    return true;
  });
  const status = mode === 'confirmed' ? 'delivered' : 'unknown';
  if (mode === 'automatic') await assert.rejects(f.resumeTask(() => {}), /未确认投递/);
  else assert.equal((await f.send('once', 'Start')).status, status);
  const states = f.events.filter(e => e.type === 'session.state').map(e => e.payload.state);
  assert.deepEqual([writes, f.events.findLast(e => e.type === 'input.receipt')?.payload.status, states], [1, status, ['starting', 'idle', 'disconnected']]);
});

test('a failed automatic continuation is logged against its turn only, without replay or a startup failure', async t => {
  let sent = 0, cleared = 0;
  const f = await ownerPane(t, [], ({ id, method, params }, send) => {
    if (method === 'turn/start' && params.threadId) sent++;
    if (params.itemsView !== 'notLoaded') return;
    send({ id, result: { data: [{ id: 'previous', status: 'interrupted' }] } });
    return true;
  });
  await f.resumeTask(() => cleared++);
  const error = { codexErrorInfo: 'httpConnectionFailed', message: 'private conversation' };
  f.notify('error', { error, willRetry: true });
  f.notify('turn/completed', { turn: { id: 'turn', status: 'failed', error } });
  await f.resumeTask(() => cleared++);
  assert.deepEqual([cleared, sent, f.log.map(e => [e.event, e.reason, e.code])], [1, 1, [['auto_continue_failed', 'auto_continue_turn', 'httpConnectionFailed']]]);
  assert.doesNotMatch(JSON.stringify(f.log), /private conversation|继续/);
});

test('a failed check for interrupted work leaves the conversation idle and sends nothing', async t => {
  const f = await ownerPane(t, [], ({ id, params }, send) => {
    if (params.itemsView !== 'notLoaded') return;
    send({ id, error: { code: -32000, message: 'private data' } });
    return true;
  });
  await assert.rejects(f.resumeTask(assert.fail), { code: -32000 });
  assert.deepEqual([f.pane.nativeState, f.log.map(e => [e.event, e.reason])], ['idle', [['auto_continue_failed', 'auto_continue_check']]]);
});

test('Codex owner echoes without client IDs settle the right inputs and complete the steered turn once', async t => {
  const f = await ownerPane(t);
  await f.send('first', 'Start'); f.echo('first');
  await f.send('next', 'Check'); await f.send('last', 'Explain');
  f.echo('last'); f.echo('next'); f.echo('next');
  assert.deepEqual(f.events.filter(e => e.type === 'input.receipt' && e.payload.status === 'consumed').map(e => e.payload.clientMessageId), ['first', 'last', 'next']);
  assert.deepEqual(f.snapshot().filter(e => e.payload.kind === 'user-message').map(e => e.payload.content.clientMessageId), ['first', 'last', 'next']);
  f.end(); f.end(); await Promise.resolve();
  assert.deepEqual([f.pane.promptQueue.list(), f.pane.nativeMessages.size, f.pane.codexActivity, f.alerts()], [[], 0, 'complete', 1]);
});

test('Codex owner echoes arriving after a completed steer cannot keep it working or rearm completion', async t => {
  const f = await ownerPane(t);
  await f.send('first', 'Start'); f.echo('first', 'first');
  await f.send('late', 'Check'); f.end();
  assert.deepEqual([f.pane.codexActivity, f.alerts()], ['complete', 1]);
  f.echo('late'); f.end(); await Promise.resolve();
  assert.deepEqual([f.pane.promptQueue.list(), f.pane.nativeMessages.size, f.pane.codexActivity, f.alerts()], [[], 0, 'complete', 1]);
});

test('Codex owner pictures survive replay and a live picture alone waits from the send', async t => {
  const f = await ownerPane(t, [
    { type: 'userMessage', id: 'caption', content: [{ type: 'text', text: 'Look' }, { type: 'image', url: picture }] },
    { type: 'userMessage', id: 'local', content: [{ type: 'localImage', path: 'private.png' }] },
    { type: 'userMessage', id: 'large', content: [{ type: 'image', url: 'data:image/png;base64,' + 'A'.repeat(5 * 1024 * 1024) }] },
  ]);
  const content = id => f.snapshot().find(e => e.itemId === id)?.payload.content;
  assert.deepEqual([content('caption')?.images, content('local')?.imagesOmitted, content('large')?.imagesOmitted], [[picture], true, true]);
  await f.send('picture', '', [picture]);
  assert.equal(f.pane.promptQueue.list()[0]?.summary, '（图片）');
  f.echo('picture', 'picture'); f.end();
  assert.deepEqual([content('item-picture').images, f.pane.promptQueue.list(), f.alerts()], [[picture], [], 1]);
});

test('Codex owner refusals retain one resendable item in the pane snapshot, excluding system notices', async t => {
  const f = await ownerPane(t);
  for (let i = 0; i < 2; i++) assert.equal((await f.send('refused', 'Retry me', [picture])).status, 'rejected');
  await f.send('refused-note', 'Notice', [], 'system');
  assert.deepEqual(f.snapshot().filter(e => e.payload.content?.unsent).map(e => [e.itemId, e.payload]), [['refused', {
    kind: 'user-message', status: 'interrupted', content: { clientMessageId: 'refused', text: 'Retry me', images: [picture], unsent: true },
  }]]);
  assert.deepEqual([f.pane.promptQueue.list(), f.alerts()], [[], 0]);
});

test('a successful Codex resend retires one matching refusal from replay, once per owner send', async t => {
  const f = await ownerPane(t);
  const unsent = () => f.snapshot().filter(e => e.payload.content?.unsent).map(e => e.itemId);
  for (const id of ['refused-a', 'refused-b']) await f.send(id, 'Again', [picture]);
  await f.send('notice', 'Again', [picture], 'system');
  await f.send('different', 'Again', ['data:image/png;base64,AQ==']);
  assert.deepEqual(unsent(), ['refused-a', 'refused-b']);
  await f.send('retry', 'Again', [picture]); f.echo('retry', 'retry');
  await f.send('retry', 'Again', [picture]);
  const old = f.snapshot().find(e => e.itemId === 'refused-a');
  assert.deepEqual([unsent(), old.payload.content], [['refused-b'], { clientMessageId: 'refused-a', text: '', images: [], unsent: false, discarded: true }]);
});

test('a Codex resend confirmed by its completed item retires one draft even if the steer response is lost', async t => {
  const f = await ownerPane(t);
  await f.send('start', 'Start');
  for (const id of ['refused-a', 'refused-b']) await f.send(id, 'Retry');
  await f.send('echo-before-loss', 'Retry');
  const snapshot = f.snapshot();
  assert.equal(snapshot.find(e => e.type === 'input.receipt' && e.payload.clientMessageId === 'echo-before-loss')?.payload.status, 'consumed');
  assert.deepEqual(snapshot.filter(e => e.payload.content?.unsent).map(e => e.itemId), ['refused-b']);
});

function heldStartup(t, hold, windowsAsk = false) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const held = Promise.withResolvers(), events = [];
  const child = memoryServer(({ id, method, params }, send) => {
    if (windowsAsk && method === 'thread/start' && !params.config?.['windows.sandbox']) {
      return send({ id, result: { thread: { id: 'read-only' }, sandbox: { type: 'readOnly' } } });
    }
    if (method === hold && (method !== 'thread/resume' || params.threadId)) return held.resolve(reply => send({ id, ...reply }));
    if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.166.0' } });
    if (!params.threadId) return send({ id, error: { code: -32602 } });
    if (method === 'thread/resume') return send({ id, result: { thread: { id: params.threadId } } });
    send({ id, result: { data: [], turn: { id: 'live' } } });
  });
  const factory = createCodexRuntime({ platform: windowsAsk ? 'win32' : process.platform, resolveExecutable: () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const session = factory.create({ cwd: os.tmpdir(), env: { CODEX_HOME: os.tmpdir() } }, e => events.push(e));
  t.after(() => session.close());
  const opened = hold === 'thread/start' ? session.start(windowsAsk ? { owner: 'gui', permissions: 'ask' } : {}) : session.resume({ providerSessionId: 'saved' });
  return { session, child, events, reply: held.promise, opened };
}

for (const [method, stage, uncertain] of [
  ['initialize', 'initialize', false], ['thread/start', 'thread_start', true], ['thread/resume', 'thread_resume', true], ['thread/turns/list', 'history', false],
]) test(`a reset during ${method} shows the last redacted line only to the owner`, async t => {
  const { readRuntimeDiagnostics } = require('../electron/features/native-session/diagnostics.cjs');
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const f = heldStartup(t, method), stderr = '{"model":"private-model","custom_key":"private-key","prompt":"private-words"}';
  await f.reply;
  f.child.stderr.write('earlier output\n' + stderr + '\n');
  f.child.stdin.emit('error', Object.assign(new Error(stderr), { code: 'ECONNRESET' }));
  f.child.signalCode = 'SIGTERM'; f.child.emit('exit', null, 'SIGTERM'); f.child.emit('close', null, 'SIGTERM');
  const error = await f.opened.catch(failure => failure);
  const info = await readRuntimeDiagnostics({ diagnostics: () => ({ stderr, processError: stderr }) }, error);
  const summary = `${stage}: process_exited${stage === method ? '' : ', ' + method} (signal SIGTERM)`, line = stderr.replace('private-key', '<secret>');
  assert.deepEqual([error.stage, error.method, error.category, error.uncertain, error.code, error.cause, error.exitCode, error.signal, info.stderr],
    [stage, method, 'write_failed', uncertain, 'write_failed', 'ECONNRESET', null, 'SIGTERM', summary]);
  assert.deepEqual([error.detail, nativePolicy.startupMessage(error, {})], [summary + ' · stderr: ' + line, 'Codex 被系统终止了（信号 SIGTERM），最后的报错：' + line]);
});

test('startup stderr masks credential fields and bearer tokens before clipping even without an exit', async t => {
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const f = heldStartup(t, 'thread/resume'), reply = await f.reply;
  f.child.stderr.write('config / ' + JSON.stringify({ custom_key: 'x'.repeat(300) + '"hidden', token: 'hidden', secret: 'hidden',
    password: 'hidden words', Authorization: 'hidden' }) + ' Bearer hidden\n');
  reply({ error: { code: -32000, message: 'rejected request' } });
  const error = await f.opened.catch(failure => failure);
  const line = 'config / {"custom_key":"<secret>","token":"<secret>","secret":"<secret>","password":"<secret>","Authorization":"<secret>"} Bearer <secret>';
  assert.equal(error.detail, 'thread_resume: rpc -32000, thread/resume · stderr: ' + line);
  assert.equal(nativePolicy.startupMessage(error, {}), 'Codex app-server 连接失败，请重试。 ' + line);
});

test('an SSH launch failure masks the remote host and credentials before initialization', async t => {
  const child = memoryServer(assert.fail), opened = Promise.withResolvers(), attached = Promise.withResolvers();
  Object.defineProperty(child, 'opened', { get() { attached.resolve(); return opened.promise; } });
  const factory = createCodexRuntime({ launchRemote: async () => ({ cwd: os.tmpdir(), child, hosts: ['remote-fixture'] }), stopChild: async () => {} });
  const session = factory.create({ kind: 'ssh' }, () => {});
  t.after(() => session.close());
  const failure = session.start().catch(error => error);
  await attached.promise;
  child.stderr.write('remote-fixture: custom_\x1b[31mkey\x1b[0m=hidden Authorization: Bearer hidden\n');
  opened.reject(new Error('process_failed'));
  const error = await failure;
  assert.equal(error.detail, 'spawn: process_failed · stderr: <host>: custom_key=<secret> Authorization: <secret>');
});

for (const code of [-32000, 'private-code']) test(`a ${typeof code} RPC code cannot expose the rejected startup request`, async t => {
  const f = heldStartup(t, 'thread/resume'), reply = await f.reply;
  reply({ error: { code, message: 'Unauthorized config {"model":"private-model","contents":"private-words"}' } });
  const error = await f.opened.catch(failure => failure);
  assert.deepEqual([error.code, error.method, error.uncertain], [typeof code === 'number' ? code : 'invalid_response', 'thread/resume', false]);
  assert.doesNotMatch(JSON.stringify([error, f.events]), /private-|Unauthorized/);
});

for (const method of ['skills/list', 'config/read']) test(`a disconnect during ${method} names that read without an uncertain resume`, async t => {
  const f = heldStartup(t, method);
  await f.reply;
  f.child.exitCode = 7; f.child.emit('exit', 7); f.child.emit('close', 7);
  await assert.rejects(f.opened, { code: 'disconnected', stage: 'host_setup', method, uncertain: false, exitCode: 7 });
});

for (const exit of [false, true]) for (const kind of ['nested JSON', 'arguments', 'joined arguments']) test(`startup masks ${kind} on ${exit ? 'exit' : 'refusal'}`, async t => {
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const f = heldStartup(t, 'thread/resume'), reply = await f.reply;
  const values = { key: 'hidden "quoted" hidden', token: 'hidden', secret: 'hidden', password: 'hidden words', authorization: 'Bearer hidden' };
  const line = kind === 'nested JSON' ? JSON.stringify({ error: JSON.stringify(values) })
    : kind === 'joined arguments' ? '--password hidden"some hidden" --key "hidden"_"more hidden" --token=hidden\'other hidden\' secret:pre`x hidden`post --secret a"x \\" hidden"b'
    : '--key hidden --token v}hidden --secret v;hidden --password v,hidden --authorization Bearer "hidden words" --api-key=v;hidden key:v,hidden password="hidden words"}hidden';
  f.child.stderr.write('earlier line\nfailed ' + line + ' end\n');
  if (exit) { f.child.exitCode = 2; f.child.emit('exit', 2); f.child.emit('close', 2); }
  else reply({ error: { code: -32000, message: 'rejected' } });
  const error = await f.opened.catch(failure => failure), shown = nativePolicy.startupMessage(error, {});
  assert.match(shown, /failed .*<secret>.* end$/);
  assert.doesNotMatch(shown + error.detail + error.diagnosticDetail, /hidden|earlier line|quoted/);
});

for (const [method, code, category, hint] of [
  ['thread/resume', -32000, 'auth', '请先登录'], ['turn/start', -32601, 'unsupported', '请升级'],
]) test(`a definite ${category} refusal during ${method} explains what to do without echoing the request`, async t => {
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const f = heldStartup(t, method), reply = await f.reply;
  reply({ error: { code, message: category === 'auth' ? 'Not logged in. private request' : 'Method not found. private request' } });
  const error = await f.opened.catch(failure => failure), shown = nativePolicy.startupMessage(error, {});
  assert.deepEqual([error.category, error.method, error.uncertain, shown.includes(hint)], [category, method, false, true]);
  assert.doesNotMatch(shown + JSON.stringify(error), /private request/);
});

for (const confirmation of ['notice', 'reply', 'both']) test(`a start ${confirmation} binds the new id before a same-read disconnect`, async t => {
  const f = heldStartup(t, 'thread/start'), reply = await f.reply;
  const announce = thread => f.child.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread } }) + '\n');
  announce({ id: 'probe', ephemeral: true });
  announce({ id: '' });
  if (confirmation !== 'reply') announce({ id: 'created' });
  if (confirmation !== 'notice') reply({ result: { thread: { id: 'created' } } });
  assert.deepEqual(f.events.filter(e => e.providerSessionId).map(e => e.providerSessionId), ['created']);
  f.child.exitCode = 2; f.child.emit('exit', 2); f.child.emit('close', 2);
  const error = await f.opened.catch(failure => failure), lost = f.events.findIndex(e => e.payload.state === 'disconnected');
  assert.ok(lost > 0 && f.events.slice(0, lost).find(e => e.providerSessionId)?.providerSessionId === 'created');
  assert.deepEqual([error.method, error.uncertain], confirmation === 'notice' ? ['thread/start', true] : [undefined, false]);
});

for (const outcome of ['notice', 'reply', 'refusal']) test(`Windows ask retires a read-only id before the replacement ${outcome}`, async t => {
  const f = heldStartup(t, 'thread/start', true), reply = await f.reply;
  const announce = id => f.child.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id } } }) + '\n');
  announce('read-only');
  if (outcome === 'notice') announce('writable');
  if (outcome === 'reply') reply({ result: { thread: { id: 'writable' }, sandbox: { type: 'workspaceWrite' } } });
  const ids = f.events.filter(e => e.type === 'context.compacting' && e.payload.active === false).map(e => e.providerSessionId);
  assert.deepEqual(ids, outcome === 'refusal' ? ['read-only', null] : ['read-only', null, 'writable']);
  if (outcome === 'reply') return assert.equal((await f.opened).providerSessionId, 'writable');
  if (outcome === 'notice') { f.child.exitCode = 2; f.child.emit('exit', 2); f.child.emit('close', 2); }
  else reply({ error: { code: -32000 } });
  await assert.rejects(f.opened, { code: outcome === 'notice' ? 'process_exited' : -32000 });
});

test('a newly allocated thread without a start acknowledgement remains uncertain at the deadline', async t => {
  const f = heldStartup(t, 'thread/start');
  await f.reply;
  f.child.stdout.write(JSON.stringify({ method: 'thread/started', params: { thread: { id: 'created' } } }) + '\n');
  t.mock.timers.tick(30000);
  await assert.rejects(f.opened, { code: 'rpc_timeout', method: 'thread/start', uncertain: true });
});

test('a slow capability probe still validates its empty parameters after the control deadline', async t => {
  const f = heldStartup(t, 'turn/steer'), reply = await f.reply;
  t.mock.timers.tick(60000);
  reply({ error: { code: -32600, message: 'Invalid request: missing field `threadId`' } });
  assert.equal((await f.opened).providerSessionId, 'saved');
});

test('a silent capability probe reports its own timeout and method, never unsupported capabilities', async t => {
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const f = heldStartup(t, 'turn/interrupt');
  await f.reply;
  t.mock.timers.tick(120000);
  await assert.rejects(f.opened, error => error.code === 'rpc_timeout' && !error.uncertain && error.detail.includes('capability_probe: rpc_timeout, turn/interrupt rpc_timeout')
    && nativePolicy.startupMessage(error, {}) === 'Codex 等了 120 秒仍没有回应，请重试。');
});

test('a reset during a capability probe survives the following process exit', async t => {
  const f = heldStartup(t, 'turn/start');
  await f.reply;
  f.child.stdin.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
  f.child.exitCode = 2; f.child.emit('exit', 2); f.child.emit('close', 2);
  await assert.rejects(f.opened, { stage: 'capability_probe', method: 'turn/start', code: 'write_failed', cause: 'ECONNRESET', uncertain: false, exitCode: 2, signal: null });
});

test('probe exit diagnostics keep only the method, classification and exit status', async t => {
  const { readRuntimeDiagnostics } = require('../electron/features/native-session/diagnostics.cjs');
  const f = heldStartup(t, 'turn/steer');
  await f.reply;
  const stderr = 'config = {"model":"private","custom_key":"hidden"}';
  f.child.stderr.write(stderr);
  f.child.exitCode = 1; f.child.emit('exit', 1); f.child.emit('close', 1);
  const error = await f.opened.catch(failure => failure);
  const line = stderr.replace('hidden', '<secret>');
  assert.deepEqual([error.code, error.cause, error.ended.lastError, error.detail.endsWith(' · stderr: ' + line)], ['process_exited', 'process_exited', line, true]);
  assert.deepEqual(await readRuntimeDiagnostics({ diagnostics: () => ({ stderr }) }, error),
    { exitCode: 1, signal: null, stderr: 'capability_probe: process_exited, turn/steer process_exited (exit 1)' });
});

test('a history timeout after resume leaves the original thread usable and ignores a late history reply', async t => {
  const f = heldStartup(t, 'thread/turns/list'), reply = await f.reply;
  t.mock.timers.tick(30000);
  const opened = await f.opened;
  reply({ result: { data: [{ id: 'old', items: [{ id: 'late', type: 'agentMessage', text: 'late' }] }] } });
  assert.deepEqual([opened.providerSessionId, f.session.snapshot().state, f.events.some(e => e.replay), f.events.find(e => e.type === 'error')?.payload.code],
    ['saved', 'idle', false, 'history_unavailable']);
  assert.equal((await f.session.send({ clientMessageId: 'new', text: 'new' })).status, 'delivered');
});

test('losing the server while reading history cannot produce an idle session', async t => {
  const f = heldStartup(t, 'thread/turns/list');
  await f.reply;
  f.child.emit('exit', 1); f.child.emit('close', 1);
  await assert.rejects(f.opened, { code: 'process_exited' });
  assert.equal(f.events.some(e => e.payload.state === 'idle' || e.payload.code === 'history_unavailable'), false);
});

test('a stop timeout preserves both the original startup error and the failed session state', async () => {
  const events = [];
  const child = memoryServer(({ id }, send) => send({ id, result: { userAgent: 'codex/0.165.0' } }));
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child,
    stopChild: async () => { throw new Error('process_stop_timeout'); } });
  const session = factory.create({ cwd: os.tmpdir(), env: {} }, event => events.push(event));
  await assert.rejects(session.start(), { code: 'unsupported_codex_version' });
  assert.equal(session.snapshot().state, 'failed');
  assert.deepEqual(events.findLast(event => event.type === 'session.state').payload, { state: 'failed', reason: 'unsupported_codex_version' });
});

test('a stop timeout preserves the history result and disposes the transport', async () => {
  const cwd = os.tmpdir(); let disposed = false;
  const child = memoryServer(({ id, method }, send) => send({ id, result: method === 'initialize'
    ? { userAgent: 'codex/0.166.0' } : { data: [{ id: 'history-thread', cwd, name: 'Prior thread', updatedAt: 5 }] } }));
  child.dispose = () => { disposed = true; };
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child,
    stopChild: async () => { throw new Error('process_stop_timeout'); } });
  assert.deepEqual(await factory.history({ cwd, env: {} }), { id: 'history-thread', title: 'Prior thread', at: 5000 });
  assert.equal(disposed, true);
});

test('a missing executable refuses a lookup before any request, just as it refuses a start', async () => {
  const factory = createCodexRuntime({ resolveExecutable: () => null, spawnProcess: assert.fail });
  const spec = { cwd: os.tmpdir(), env: {} };
  for (const lookup of [factory.history(spec), factory.models(spec), factory.create(spec, () => {}).start()]) {
    await assert.rejects(lookup, error => error.code === 'codex_cli_required' && error.stage === 'resolve_executable'
      && !('method' in error) && error.uncertain === false && error.exitCode === null);
  }
});

for (const [method, stage, category, code] of [
  ['initialize', 'initialize'], ['thread/list', 'history'], ['thread/read', 'history'], ['model/list', 'models'],
  ['thread/list', 'history', 'auth', -32000], ['initialize', 'initialize', 'unsupported', -32601],
]) test(`a read-only ${method} ${category || 'exit'} identifies the request without an uncertain write`, async () => {
  const child = memoryServer(({ id, method: current }, send) => {
    if (current !== method) return send({ id, result: current === 'initialize' ? { userAgent: 'codex/0.166.0' } : { data: [] } });
    if (category) return send({ id, error: { code, message: 'Not logged in. private request' } });
    child.exitCode = 7; child.emit('exit', 7); child.emit('close', 7);
  });
  const factory = createCodexRuntime({ resolveExecutable: () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const error = await factory[stage === 'models' ? 'models' : 'history']({ cwd: os.tmpdir(), env: {}, providerSessionId: 'saved' }).catch(failure => failure);
  assert.deepEqual([error.stage, error.method, error.code, error.category, error.uncertain, error.exitCode, error.signal],
    [stage, method, code ?? 'process_exited', category ?? 'process_exited', false, category ? null : 7, null]);
  assert.doesNotMatch(JSON.stringify(error), /private request/);
});

test('changing the Codex working directory rewrites both slash forms at path boundaries', () => {
  const cwd = 'C:\\proj', wireCwd = 'C:\\expanded';
  const context = 'Use "C:\\proj\\README" and C:/proj/skills (C:\\proj), keep C:\\proj2\\README and C:/project.';
  assert.equal(replaceContextCwd(context, cwd, wireCwd),
    'Use "C:\\expanded\\README" and C:/expanded/skills (C:\\expanded), keep C:\\proj2\\README and C:/project.');
});

test('finishing a Codex turn discards input payloads except the candidate for one safe retry', () => {
  const image = { type: 'image', url: 'data:image/png;base64,c3ludGhldGlj' };
  const done = { status: 'consumed', input: [image] }, retry = { status: 'delivered', input: [image] };
  const entries = new Set([done, retry]);
  releaseTurnInputs(entries, retry);
  assert.deepEqual(done, { status: 'consumed' });
  assert.deepEqual(retry, { status: 'delivered', input: [image] });
  assert.equal(entries.size, 0);
});

test('Codex keeps accepting inputs after its receipt cap, while recent inputs still deduplicate', async t => {
  const cwd = os.tmpdir(), idle = new EventEmitter();
  let turns = 0;
  const child = memoryServer(({ id, method, params }, send) => {
    if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.166.0' } });
    else if (method === 'thread/start') send({ id, result: { thread: { id: 'receipt-cap-thread' }, sandbox: { type: 'workspaceWrite' } } });
    else if (!params.threadId) send({ id, error: { code: -32602, message: 'Required threadId' } });
    else if (method === 'turn/start') {
      const turn = { id: String(++turns), status: 'inProgress' };
      send({ id, result: { turn } });
      send({ method: 'turn/started', params: { turn } });
      send({ method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } });
    }
  });
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const session = factory.create({ cwd, env: {} }, event => { if (event.type === 'session.state' && event.payload.state === 'idle') idle.emit('idle'); });
  t.after(() => session.close());
  await session.start();
  for (let number = 0; number <= 2000; number++) {
    const settled = once(idle, 'idle');
    assert.equal((await session.send({ clientMessageId: String(number), text: 'synthetic input' })).status, 'delivered');
    await settled;
  }
  assert.equal((await session.send({ clientMessageId: '2000', text: 'synthetic input' })).status, 'delivered');
  assert.equal(turns, 2001);
});

async function until(predicate) {
  for (let n = 0; n < 200; n++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('Synthetic runtime timeout');
}
function fixture(t, mode = 'normal') {
  const events = [], lifetime = resources(t), calls = [], reported = new EventEmitter();
  const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', now: () => 1000,
    spawnProcess: (_file, args, options) => {
      calls.push({ args, options });
      const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/codex-app-server.cjs')], {
        ...options, env: codexReadDelayEnv({ ...options.env, SYNTHETIC_CODEX_MODE: mode }) }); return lifetime.child(child);
    } });
  const spec = { projectId: 'project', terminalId: 'terminal', runtimeSessionId: 'runtime', cwd: os.tmpdir(),
    model: 'synthetic-model', effort: 'high', fast: true, env: { PATH: '', CODEX_HOME: path.join(os.tmpdir(), 'synthetic-codex-home') } };
  const runtime = factory.create(spec, event => { events.push(event); if (event.type === 'turn.completed') reported.emit(event.type, event.payload); });
  lifetime.defer('close runtime', () => runtime.close());
  return { events, factory, runtime, spec, calls, reported };
}
for (const mode of ['structured', 'spend-limit']) test(`G8 real app-server adapter forwards ${mode} structured turn data`, async t => {
  const f = fixture(t, mode); await f.runtime.start(); await f.runtime.send({ clientMessageId: 'structured-input', text: 'offline' });
  await until(() => f.events.some(event => event.type === 'turn.completed'));
  const result = f.events.find(event => event.type === 'turn.completed').payload;
  assert.equal(result.costUsdMicros, null);
  if (mode === 'structured') { assert.equal(result.durationMs, 123); assert.equal(result.tokens.input, 10); assert.equal(result.tokens.output, 3); }
  else { assert.equal(result.status, 'failed'); assert.equal(result.terminalReason, 'usageLimitExceeded'); assert.match(result.message, /用量/);
    assert.equal(f.events.find(event => event.type === 'limits.updated' && event.payload.notice)?.payload.notice.code, 'spend_limit'); assert.equal(JSON.stringify(f.events).includes('Never expose'), false); }
});

for (const allowFreshResume of [false, true]) test(`F14 a missing empty thread starts fresh only when the host proves no history (${allowFreshResume})`, async t => {
  const f = fixture(t, 'empty-thread');
  const spec = { ...f.spec, providerSessionId: '11111111-1111-4111-8111-111111111111', allowFreshResume };
  if (!allowFreshResume) await assert.rejects(f.runtime.resume(spec), error => error.missingThread === true);
  else {
    await f.runtime.resume(spec); assert.equal(f.runtime.threadResponse.thread.id, 'synthetic-thread');
    assert.equal(f.events.some(event => event.type === 'turn.started' || event.type === 'input.receipt'), false);
  }
});

test('Codex reports weekly quota without a rejection, shows a failed request and clears it after success', async t => {
  const { events, runtime, reported } = fixture(t, 'weekly-limit');
  await runtime.start();
  await runtime.readLimits();
  const turn = async (id, status) => {
    const done = once(reported, 'turn.completed');
    assert.equal((await runtime.send({ clientMessageId: id, text: id })).status, 'delivered');
    assert.equal((await done)[0].status, status);
  };
  const limits = () => events.findLast(event => event.type === 'limits.updated').payload;
  await turn('allowed', 'completed');
  assert.equal(limits().limitsById.codex.secondary.usedPercent, 100);
  assert.equal(events.some(event => event.type === 'limits.updated' && event.payload.notice), false);
  await turn('refused', 'failed');
  assert.deepEqual(limits().notice, { code: 'rate_limited', message: 'Codex 请求受到限流。', resetsAtMs: 200000 });
  const refusal = events.length;
  await turn('recovered', 'completed');
  assert.equal(limits().notice, null);
  assert.equal(limits().limitsById.codex.secondary.usedPercent, 100);
  assert.equal(events.slice(refusal).some(event => event.type === 'limits.updated' && event.payload.notice && event.payload.providerStatus !== 'rejected'), false);
});

test('native start, final snapshot replacement, completion dedup and limits are provider snapshots', async t => {
  const f = fixture(t); await f.runtime.start();
  assert.equal((await f.runtime.send({ clientMessageId: 'one', text: 'hello' })).status, 'delivered');
  await until(() => f.events.some(x => x.type === 'turn.completed'));
  assert.equal(f.events.filter(x => x.type === 'turn.started').length, 1);
  assert.equal(f.runtime.snapshot().state, 'idle');
  assert.equal(f.runtime.snapshot().items[0].content.text, 'final answer');
  assert.deepEqual(f.events.find(x => x.type === 'routing.updated').payload.observed, { model: null, effort: null, fast: null });
  assert.deepEqual(f.calls[0].args, ['app-server', '--listen', 'stdio://']);
  const [limits, models, usage] = await Promise.all([f.runtime.readLimits(), f.runtime.models(), f.runtime.readUsage()]);
  assert.equal(limits.resetCredits.availableCount, 2);
  assert.equal(limits.limitsById.codex.primary.resetsAtMs, 100000);
  assert.deepEqual(f.factory.limits('runtime'), limits);
  assert.deepEqual(models.map(model => model.value), ['synthetic-model']);
  assert.equal(usage.tokenUsage.totalTokens, 50);
  assert.ok(f.runtime.snapshot().events.every(x => x.replay));
});

test('busy input steers the same turn, duplicate IDs are idempotent and conflicts fail', async t => {
  const f = fixture(t, 'hold'); await f.runtime.start();
  await f.runtime.send({ clientMessageId: 'first', text: 'hello' });
  const [a, b] = await Promise.all([f.runtime.send({ clientMessageId: 'second', text: 'change' }), f.runtime.send({ clientMessageId: 'second', text: 'change' })]);
  assert.deepEqual(a, b); assert.equal(a.status, 'delivered');
  assert.equal(f.events.filter(x => x.type === 'turn.started').length, 1);
  await assert.rejects(f.runtime.send({ clientMessageId: 'second', text: 'conflict' }), /conflict/);
  await f.runtime.interrupt(); await until(() => f.runtime.snapshot().state === 'idle');
  assert.equal(f.events.find(x => x.type === 'turn.completed').payload.status, 'interrupted');
});

test('steer written before process loss becomes unknown, and duplicates never restart it', async t => {
  const f = fixture(t, 'disconnect'); await f.runtime.start();
  await f.runtime.send({ clientMessageId: 'first', text: 'hello' });
  const input = { clientMessageId: 'second', text: 'change' };
  assert.equal((await f.runtime.send(input)).status, 'unknown');
  assert.equal((await f.runtime.send(input)).status, 'unknown'); assert.equal(f.calls.length, 1);
});

test('explicit rejected steer verifies thread idle before starting a following turn', async t => {
  const f = fixture(t, 'race'); await f.runtime.start();
  await f.runtime.send({ clientMessageId: 'first', text: 'hello' });
  assert.equal((await f.runtime.send({ clientMessageId: 'second', text: 'following' })).status, 'delivered');
  assert.equal(f.events.filter(x => x.type === 'turn.started').length, 2);
  assert.equal((await f.runtime.history()).nextCursor, 'next-page');
});

// A resumed Codex whose first turn/start and turn/steer wait for the test's answer; turn/interrupt ends the turn it names.
async function heldTurns(t) {
  const calls = [], held = new Map(), answers = [], events = [];
  const child = memoryServer(({ id, method, params, result }, send) => {
    if (!method) return answers.push({ id, result });
    if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.166.0' } });
    // The startup capability probes name no thread.
    if (!params.threadId) return send({ id, error: { code: -32602 } });
    calls.push(method);
    if (method === 'thread/resume') return send({ id, result: { thread: { id: params.threadId } } });
    if (/^turn\/(start|steer)$/.test(method) && !held.has(method)) return held.set(method, reply => send({ id, ...reply }));
    if (method === 'turn/interrupt') send({ method: 'turn/completed', params: { threadId: 'saved', turn: { id: params.turnId, status: 'interrupted' } } });
    if (method === 'thread/read') return send({ id, result: { thread: { id: 'saved', status: { type: 'idle' } } } });
    send({ id, result: { data: params.itemsView === 'notLoaded' ? [{ id: 'live', status: 'interrupted' }] : [], turn: { id: 'again' } } });
  });
  const factory = createCodexRuntime({ resolveExecutable: () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const session = factory.create({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: os.tmpdir(), env: { CODEX_HOME: os.tmpdir() } }, e => events.push(e));
  t.after(() => session.close());
  await session.resume({ providerSessionId: 'saved' });
  const started = session.send({ clientMessageId: 'first', text: 'hello' });
  await until(() => held.has('turn/start'));
  return { session, events, held, answers, started, say: message => child.stdout.write(JSON.stringify(message) + '\n'),
    sent: () => calls.filter(method => /^turn\/|^thread\/read$/.test(method)) };
}

test('a plain stop interrupts the turn an unanswered turn/start names and refuses an input not written yet', async t => {
  const f = await heldTurns(t);
  const queued = f.session.send({ clientMessageId: 'second', text: 'more' }), stopped = f.session.interrupt();
  f.held.get('turn/start')({ result: { turn: { id: 'live' } } });
  await stopped;
  assert.deepEqual([(await f.started).status, f.session.snapshot().state, f.sent()], ['delivered', 'idle', ['turn/start', 'turn/interrupt']]);
  assert.equal((await queued).status, 'rejected');
});

test('a steer Codex refuses after a plain stop is never started again as a turn of its own', async t => {
  const f = await heldTurns(t);
  f.held.get('turn/start')({ result: { turn: { id: 'live' } } });
  await f.started;
  const steer = f.session.send({ clientMessageId: 'second', text: 'more' });
  await until(() => f.held.has('turn/steer'));
  await f.session.interrupt();
  f.held.get('turn/steer')({ error: { code: -32602, message: 'no active turn' } });
  assert.deepEqual([(await steer).status, f.sent()], ['rejected', ['turn/start', 'turn/steer', 'turn/interrupt']]);
});

test('an approval whose item ID is outside the event form still reaches the pane, and Codex is answered by its own request ID', async t => {
  const f = await heldTurns(t);
  f.held.get('turn/start')({ result: { turn: { id: 'live' } } });
  await f.started;
  for (const [id, itemId] of [['slash', 'order/read'], ['long', 'x'.repeat(161)], ['plain', 'call_1']]) {
    f.say({ id, method: 'item/commandExecution/requestApproval', params: { threadId: 'saved', turnId: 'live', itemId, command: 'ls' } });
  }
  await until(() => f.session.snapshot().requests.length === 3);
  const opened = f.events.filter(event => event.type === 'request.opened');
  assert.deepEqual(opened.map(event => [validEvent(event), event.itemId]), [[true, null], [true, null], [true, 'call_1']]);
  f.session.answer(opened[0].payload.requestId, { decision: 'allow' });
  await until(() => f.answers.length);
  assert.deepEqual(f.answers, [{ id: 'slash', result: { decision: 'accept' } }]);
});

test('request tickets wait, are consumed once, and closing cancels them without auto allow', async t => {
  const f = fixture(t, 'approval'); await f.runtime.start(); await f.runtime.send({ clientMessageId: 'first', text: 'hello' });
  await until(() => f.runtime.snapshot().requests.length);
  assert.equal(f.runtime.snapshot().state, 'waiting');
  const request = f.runtime.snapshot().requests[0];
  assert.throws(() => f.runtime.answer(request.requestId, { decision: 'invalid' }), /invalid/);
  f.runtime.answer(request.requestId, { decision: 'deny' });
  assert.throws(() => f.runtime.answer(request.requestId, { decision: 'allow' }), /expired/);
  assert.equal(f.events.filter(x => x.type === 'request.resolved').length, 1);
});

test('resumed threads have exclusive occupancy and release on close', async t => {
  const f = fixture(t), g = fixture(t);
  await f.runtime.resume({ providerSessionId: 'same-thread' });
  // Different runtime identity, same home and thread.
  g.spec.runtimeSessionId = 'second-runtime';
  const second = g.factory.create({ ...g.spec, runtimeSessionId: 'second-runtime' }, () => {});
  t.after(() => second.close());
  await assert.rejects(second.resume({ providerSessionId: 'same-thread' }), /thread_in_use/);
  await f.runtime.close();
});

test('closing a local session stops every process its app-server started, and the folder they ran in can be removed', async t => {
  const fs = require('node:fs'), lifetime = resources(t), root = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-codex-tree-'));
  const cwd = path.join(root, 'project'), pidFile = path.join(root, 'helper.pid'); fs.mkdirSync(cwd);
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
  let helper = null;
  lifetime.defer('stop a surviving helper and remove the folder', async () => {
    if (helper && alive(helper)) process.kill(helper, 'SIGKILL');
    await removeTree(root);
  });
  const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', spawnProcess: (_file, args, options) => lifetime.child(spawn(process.execPath,
    [path.join(__dirname, 'fixtures/codex-app-server.cjs'), ...args], { ...options, env: { ...options.env, SYNTHETIC_CODEX_MODE: 'grandchild', SYNTHETIC_GRANDCHILD_PID: pidFile } })) });
  const session = factory.create({ projectId: 'project', terminalId: 'tree', cwd, env: { PATH: '', CODEX_HOME: path.join(root, 'home') } }, () => {});
  lifetime.defer('close runtime', () => session.close());
  await session.start();
  helper = Number(fs.readFileSync(pidFile, 'utf8')); assert.ok(alive(helper));
  // The stand-in leaves on end of input as Codex does: a tree stop that comes after that finds no tree to stop.
  await session.close();
  await until(() => !alive(helper));
  await removeTree(cwd);
});

test('sparse limits retain missing fields, never infer recovery, and reject unsafe integers', () => {
  const before = mergeLimits(null, { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1 } }, rateLimitResetCredits: { availableCount: 2 }, ordinaryUsageAllowed: false }, 'scope', 1);
  const after = mergeLimits(before, { rateLimits: { limitId: 'codex', secondary: { usedPercent: 1, resetsAt: 5 } } }, 'scope', 2);
  assert.equal(after.resetCredits.availableCount, 2); assert.equal(after.ordinaryUsageAllowed, false);
  assert.deepEqual(after.limitsById.codex.primary, before.limitsById.codex.primary);
  assert.equal(mergeLimits(after, { rateLimitResetCredits: { availableCount: 2 ** 60 } }, 'scope').resetCredits.availableCount, null);
  assert.equal(tokenUsage({ total: { outputTokens: 2 ** 60 } }).output, null);
});

function rpcFixture(onNotification = () => {}) {
  const child = new EventEmitter(), writes = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new Writable({ write(chunk, _encoding, callback) { writes.push(JSON.parse(chunk.toString())); callback(); } });
  return { child, writes, rpc: createRpc(child, { timeout: 30, onNotification }) };
}
test('JSONL handles split UTF-8, notifications, typed IDs and out-of-order responses', async () => {
  const notices = [], f = rpcFixture((method, params) => notices.push({ method, params }));
  const a = f.rpc.request('a', {}), b = f.rpc.request('b', {});
  const data = Buffer.from(JSON.stringify({ method: 'notice', params: { text: '汉字' } }) + '\n');
  const at = data.indexOf(Buffer.from('汉')) + 1; f.child.stdout.write(data.subarray(0, at)); f.child.stdout.write(data.subarray(at));
  f.child.stdout.write(JSON.stringify({ id: 1, result: 'wrong type' }) + '\n');
  f.child.stdout.write(JSON.stringify({ id: '2', result: 'b' }) + '\n' + JSON.stringify({ id: '1', result: 'a' }) + '\n');
  assert.deepEqual(await Promise.all([a, b]), ['a', 'b']); assert.equal(notices[0].params.text, '汉字'); f.rpc.close();
});
test('written timeouts, invalid JSON and overlarge frames settle pending RPC without replay', async () => {
  const f = rpcFixture(); await assert.rejects(f.rpc.request('turn/steer', {}), error => error.uncertain === true);
  assert.equal(f.writes.length, 1); f.rpc.close();
  for (const text of ['broken\n', 'x'.repeat(MAX_FRAME + 1)]) {
    const g = rpcFixture(), pending = assert.rejects(g.rpc.request('query', {})); g.child.stdout.write(text); await pending; g.rpc.close();
  }
});

test('final items replace deltas, duplicate finals and raw reasoning are ignored', () => {
  const seen = [], events = createEvents({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, x => seen.push(x), () => 1);
  events.notification('item/agentMessage/delta', { itemId: 'a', delta: 'partial' });
  events.notification('item/completed', { item: { id: 'a', type: 'agentMessage', text: 'final' } });
  events.notification('item/completed', { item: { id: 'a', type: 'agentMessage', text: 'duplicate' } });
  events.notification('item/reasoning/textDelta', { itemId: 'secret', delta: 'not displayed' });
  assert.equal(seen.length, 2); assert.equal(events.snapshot().items[0].content.text, 'final');
});

test('backpressure preserves one write per request and queued timeouts are not delivery unknown', async () => {
  const child = new EventEmitter(), writes = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new EventEmitter(); child.stdin.end = () => {};
  child.stdin.write = line => { writes.push(JSON.parse(line)); return false; };
  const rpc = createRpc(child, { timeout: 40 });
  const first = rpc.request('first', {}), second = rpc.request('second', {});
  const firstCheck = assert.rejects(first, error => error.uncertain === true);
  const secondCheck = assert.rejects(second, error => error.uncertain === false);
  await Promise.all([firstCheck, secondCheck]); assert.equal(writes.length, 1);
  child.stdin.emit('drain'); assert.equal(writes.length, 1, 'an expired queued input is not written after drain'); rpc.close();
});

test('RPC write receipts follow the actual write, including backpressure, and never fire for an expired queued request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter(), writes = [], received = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new EventEmitter(); child.stdin.end = () => {};
  child.stdin.write = line => { writes.push(JSON.parse(line)); return false; };
  const rpc = createRpc(child, { timeout: 100 }); t.after(() => rpc.close());
  const first = rpc.request('first', {}, 100, { onWritten: () => received.push(writes.at(-1).method) });
  const second = rpc.request('second', {}, 100, { onWritten: () => received.push(writes.at(-1).method) });
  assert.deepEqual(received, ['first']);
  child.stdin.emit('drain'); assert.deepEqual(received, ['first', 'second']);
  const expired = assert.rejects(rpc.request('expired', {}, 100, { onWritten: () => received.push('expired') }), error => error.uncertain === false);
  const firstCheck = assert.rejects(first, error => error.uncertain === true), secondCheck = assert.rejects(second, error => error.uncertain === true);
  t.mock.timers.tick(100); await Promise.all([firstCheck, secondCheck, expired]);
  child.stdin.emit('drain'); assert.deepEqual(received, ['first', 'second']);
});

test('a permissions RPC gets its full response deadline after a queued write', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new EventEmitter(); child.stdin.end = () => {}; child.stdin.write = () => false;
  const rpc = createRpc(child, { timeout: 100 }); t.after(() => rpc.close());
  const first = assert.rejects(rpc.request('first', {}), error => error.uncertain === true);
  const changed = rpc.request('thread/settings/update', {}, 100, { timeoutFromWrite: true }); changed.catch(() => {});
  t.mock.timers.tick(90); child.stdin.emit('drain');
  t.mock.timers.tick(10); await first;
  child.stdout.write(JSON.stringify({ id: '2', result: {} }) + '\n');
  assert.deepEqual(await changed, {}, 'queueing did not consume the written request response interval');
});

test('EPIPE rejects written requests without rewriting them and truncated frames disconnect', async () => {
  const f = rpcFixture(), failed = assert.rejects(f.rpc.request('turn/start', {}), { code: 'write_failed', cause: 'EPIPE', uncertain: true });
  f.child.stdin.emit('error', Object.assign(new Error('synthetic'), { code: 'EPIPE' })); await failed; assert.equal(f.writes.length, 1);
  const g = rpcFixture(), pending = assert.rejects(g.rpc.request('read', {}), /truncated_frame/);
  g.child.stdout.end('{'); await pending;
});

test('synchronous pipe errors carry only recognized connection failures', async () => {
  for (const code of ['EPIPE', ['ECONNRESET'], 'private config']) {
    const { child, rpc } = rpcFixture();
    child.stdin.write = () => { throw Object.assign(new Error('private'), { code }); };
    await assert.rejects(rpc.request('turn/start', {}), error => error.code === 'write_failed' && error.cause === (code === 'EPIPE' ? code : undefined));
  }
});

test('snapshot reconstructs an item after more than one event window of deltas', () => {
  const events = createEvents({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1);
  for (let n = 0; n < 500; n++) events.notification('item/agentMessage/delta', { itemId: 'a', delta: 'x' });
  const snapshot = events.snapshot(); assert.equal(snapshot.lastSequence, 500);
  assert.equal(snapshot.events.length, 1); assert.equal(snapshot.events[0].payload.content.text.length, 500);
});

test('a failed start reaps an exited child whose inherited pipes keep close open', async t => {
  const lifetime = resources(t), child = new EventEmitter(), initialized = Promise.withResolvers(), armed = Promise.withResolvers();
  const timers = { setTimeout(fn, delay) { const task = { fn, delay }; armed.resolve(task); return task; }, clearTimeout() {} };
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  child.stdin = new Writable({ write(_bytes, _encoding, done) { initialized.resolve(); done(); } });
  let closed = false;
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('close', () => {
    if (!closed && [child.stdin, child.stdout, child.stderr].every(stream => stream.destroyed)) { closed = true; child.emit('close', 127); }
  });
  const factory = createCodexRuntime({ timers, resolveExecutable: async () => 'synthetic-only', spawnProcess: () => lifetime.child(child) });
  const session = factory.create({ projectId: 'p', terminalId: 't', cwd: os.tmpdir(), env: { PATH: '' } }, () => {});
  lifetime.defer('close runtime', () => session.close());
  const failure = assert.rejects(session.start(), error => /exit 127/.test(error.detail));
  await initialized.promise; child.exitCode = 127; child.emit('exit', 127);
  const timer = await armed.promise; assert.equal(timer.delay, 3000); timer.fn(); await failure;
  assert.equal(closed, true, 'the host released the inherited pipes and received close before reporting the detail');
});

test('startup diagnostics end when the bounded stop settles, even when the exited child never reports close', async () => {
  const child = new EventEmitter(), armed = Promise.withResolvers(), stopped = Promise.withResolvers();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough(); child.exitCode = null;
  const timers = { setTimeout(fn, delay) { const task = { fn, delay }; armed.resolve(task); return task; }, clearTimeout() {} };
  const rpc = createRpc(child);
  child.stderr.emit('data', 'last words before exit'); child.exitCode = 1; child.emit('exit', 1);
  const diagnostics = rpc.diagnostics({ stop: () => stopped.promise, timers });
  const timer = await armed.promise; assert.equal(timer.delay, 3000);
  timer.fn(); stopped.resolve();
  // The settle point is the stop itself: an inherited pipe holder may keep close from ever arriving.
  assert.deepEqual(await diagnostics, { stderr: 'last words before exit', processError: null, exitCode: 1, signal: null });
});

for (const exits of [true, false]) test(`startup write failure ${exits ? 'uses a late exit code' : 'falls back at the diagnostic deadline'}`, async t => {
  const child = new EventEmitter(), armed = Promise.withResolvers();
  child.exitCode = null; child.signalCode = null;
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(_bytes, _encoding, done) { done(new Error('EPIPE')); } });
  const exit = (code, signal = null) => {
    child.exitCode = code; child.signalCode = signal;
    child.emit('exit', code, signal); child.emit('close', code, signal);
  };
  child.kill = () => exit(null, 'SIGKILL');
  const timers = { setTimeout(fn, delay) { armed.resolve({ fn, delay }); }, clearTimeout() {} };
  const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', spawnProcess: () => child, timers });
  const runtime = factory.create({ cwd: os.tmpdir(), env: { PATH: '' } }, () => {});
  t.after(() => runtime.close());
  const failure = runtime.start().then(() => assert.fail('the start must fail'), error => error);
  const timer = await Promise.race([armed.promise, failure.then(error => assert.fail(error.detail))]);
  assert.equal(timer.delay, 250);
  if (exits) {
    child.stderr.write('codex: invalid config\n');
    exit(3);
  } else timer.fn();
  assert.equal((await failure).detail, exits ? 'initialize: process_exited (exit 3) · stderr: codex: invalid config' : 'initialize: write_failed');
});

test('a failed start carries its stage, exit code and redacted stderr tail, and a protocol error its code and message', async t => {
  const lifetime = resources(t);
  const stderr = 'early line one\nearly line two\n\x1b[31mERROR\x1b[0m config: token=abcdefsecret123 Authorization: Bearer sk-proj-abcdefghijklmn\n'
    + "/usr/bin/env: 'node': No such file or directory\n";
  const orders = [['stderr', 'stdout', 'exit'], ['stderr', 'exit', 'stdout'], ['stdout', 'stderr', 'exit'],
    ['stdout', 'exit', 'stderr'], ['exit', 'stderr', 'stdout'], ['exit', 'stdout', 'stderr']];
  for (const order of orders) {
    const child = new EventEmitter(), initialized = Promise.withResolvers(), events = [];
    let closed = false;
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.stdin = new Writable({ write(_bytes, _encoding, done) { initialized.resolve(); done(); } });
    child.kill = () => { child.exitCode = 127; child.emit('exit', 127); child.emit('close', 127); };
    const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', spawnProcess: () => lifetime.child(child) });
    const runtime = factory.create({ projectId: 'project', terminalId: 'terminal', cwd: os.tmpdir(), env: { PATH: '' } }, event => events.push(event));
    lifetime.defer('close runtime', () => runtime.close());
    const failed = runtime.start().then(() => assert.fail('the start must fail'), error => {
      assert.equal(closed, true, 'failure detail is finalized only after child close'); return error;
    });
    await initialized.promise;
    for (const event of order) {
      if (event === 'stderr') child.stderr.emit('data', stderr);
      else if (event === 'stdout') child.stdout.emit('end');
      else { child.exitCode = 127; child.emit('exit', 127); }
    }
    closed = true; child.emit('close', 127);
    const error = await failed;
    assert.match(error.detail, /^initialize: (?:disconnected|process_exited) \(exit 127\) · stderr: \/usr\/bin\/env: 'node': No such file or directory$/);
    assert.ok(!events.some(event => JSON.stringify(event).includes('No such file')), 'stderr is never published as an event');
  }
  const { startupDetail } = require('../electron/features/agents/start-failure.cjs');
  assert.equal(startupDetail(Object.assign(new Error('rpc_rejected'), { code: -32600, serverMessage: 'Invalid request: unknown variant `fast`', stage: 'thread_start' })),
    'thread_start: rpc -32600, Invalid request: unknown variant `fast`');
  // A newer server words a missing field differently: the probe's refusal keeps what the server said.
  const { probeCapabilities } = require('../electron/features/codex-app-server/compatibility.cjs');
  const reworded = await probeCapabilities({ request: async () => { throw Object.assign(new Error('rpc_rejected'), { code: -32600, serverMessage: 'Invalid request: missing field `threadId` at line 1 column 2' }); } })
    .then(() => assert.fail('the probe must refuse'), error => Object.assign(error, { stage: 'capability_probe' }));
  assert.equal(startupDetail(reworded), 'capability_probe: unsupported_codex_capabilities, thread/resume rpc_-32600, Invalid request: missing field `threadId` at line 1 column 2');
  const long = startupDetail(Object.assign(new Error('process_exited'), { stage: 'initialize' }), { stderr: 'x'.repeat(2000) + ' the end', exitCode: 1 });
  assert.ok(long.length <= 300 && long.endsWith(' the end'), 'a long tail is cut from its start');
  const { username, homedir } = os.userInfo();
  const secrets = startupDetail(Object.assign(new Error('process_exited'), { stage: 'initialize' }), { stderr: [
    'GET https://api.example.invalid/v1?model=x&key=AIzaQUERYSECRET1 failed; Authorization: Basic dXNlcjpCQVNJQ1NFQ1JFVA==', 'x-api-key: HEADERSECRET123',
    `\x1b]8;;https://link.example.invalid/?token=LINKSECRET\x1b\\open\x1b]8;;\x1b\\ \x1b]0;title\x07ssh test_ssh failed for ${username} in ${homedir}`].join('\n') },
    { hosts: ['test_ssh', 'vm.example.invalid'] });
  for (const hidden of ['AIzaQUERYSECRET1', 'dXNlcjpCQVNJQ1NFQ1JFVA', 'HEADERSECRET123', 'LINKSECRET', 'link.example.invalid', 'title', '\x1b', 'test_ssh', username, homedir])
    assert.ok(!secrets.includes(hidden), `${hidden} is redacted: ${secrets}`);
  assert.match(secrets, /&key=<secret> failed; Authorization: Basic <secret> \/ x-api-key: <secret> \//);
  assert.match(secrets, /open ssh <host> failed for <user> in <home>$/, 'a hyperlink keeps its text; host, user and home are named only by kind');
});

// Codex 0.173 waited 14.6 to 25.5 s, silent, before answering initialize on a cold index (more on a busier computer), then took seconds more
// to resume a 105 MB conversation: the eight-second control deadline gave up on real long conversations.
test('resuming a long conversation waits for a silent Codex past the control deadline and fails once, in words, after its silence', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const resume = () => {
    const held = Promise.withResolvers(), written = [];
    const child = memoryServer(({ id, method, params }, send) => {
      written.push(params.threadId ? method : 'probe');
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.166.0' } });
      else if (method === 'thread/resume' && params.threadId) held.resolve(() => send({ id, result: { thread: { id: 'long-thread', status: { type: 'idle' } } } }));
      else if (method === 'thread/turns/list') send({ id, result: { data: [] } });
      else send({ id, error: { code: -32602, message: 'Required threadId' } });
    });
    const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
    const session = factory.create({ cwd: os.tmpdir(), env: {} }, () => {});
    t.after(() => session.close());
    return { session, held: held.promise, written, resumed: session.resume({ providerSessionId: 'long-thread' }) };
  };
  const slow = resume();
  const answer = await slow.held;
  t.mock.timers.tick(60000);
  answer();
  assert.equal((await slow.resumed).providerSessionId, 'long-thread', 'a minute of loading is not a failure');
  await slow.session.close();

  const silent = resume();
  await silent.held;
  let settled = false;
  silent.resumed.catch(() => {}).finally(() => { settled = true; });
  t.mock.timers.tick(119999);
  for (let step = 0; step < 20; step++) await null;
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  const error = await silent.resumed.then(() => assert.fail('a silent Codex must fail'), failure => failure);
  assert.deepEqual([error.code, error.method, error.uncertain], ['rpc_timeout', 'thread/resume', true]);
  assert.equal(silent.written.filter(method => method === 'thread/resume').length, 1, 'no second attempt');
  assert.equal(nativePolicy.startupMessage(error, {}), 'Codex 等了 120 秒仍没有回应，请重试。');
});

test('a Codex that exits or is stopped while starting is described by its exit and last error, never by stage or internal code', async t => {
  const lifetime = resources(t);
  const { nativePolicy } = require('../electron/features/codex-app-server/adapter.cjs');
  const internal = /initialize|capability_probe|thread_resume|rpc_timeout|process_exited|disconnected|write_failed|原因|stderr/;
  for (const [code, signal, stderr, expected] of [
    [3, null, 'early line\n\x1b[2m2026-12-02T07:59:23.729011Z\x1b[0m \x1b[31mERROR\x1b[0m codex_core::config: invalid config token=abcdefsecret123\n',
      'Codex 启动后退出了（退出码 3），最后的报错：invalid config token=<secret>'],
    [1, null, '', 'Codex 启动后退出了（退出码 1），请重试。'],
    [1, null, 'custom_key=' + 'x'.repeat(4096), 'Codex 启动后退出了（退出码 1），请重试。'],
    [null, 'SIGKILL', 'killed\n', 'Codex 被系统终止了（信号 SIGKILL），最后的报错：killed'],
  ]) {
    const child = new EventEmitter(), initialized = Promise.withResolvers();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null; child.signalCode = null;
    child.stdin = new Writable({ write(_bytes, _encoding, done) { initialized.resolve(); done(); } });
    const factory = createCodexRuntime({ resolveExecutable: async () => 'synthetic-only', spawnProcess: () => lifetime.child(child) });
    const runtime = factory.create({ projectId: 'project', terminalId: 'terminal', cwd: os.tmpdir(), env: { PATH: '' } }, () => {});
    lifetime.defer('close runtime', () => runtime.close());
    const failed = runtime.resume({ providerSessionId: 'thread' }).then(() => assert.fail('the start must fail'), error => error);
    await initialized.promise;
    if (stderr) child.stderr.emit('data', stderr);
    child.exitCode = code; child.signalCode = signal; child.emit('exit', code, signal); child.emit('close', code, signal);
    const error = await failed, message = nativePolicy.startupMessage(error, {});
    assert.match(error.detail, /^initialize: /, 'the diagnostic detail keeps the stage for logs');
    assert.equal(message, expected);
    assert.doesNotMatch(message, internal);
  }
});

test('Codex thread/start downgrades silent default fallback and retries once on serviceTier RPC rejection', async t => {
  const cwd = os.tmpdir();
  let serial = 0;
  const runCase = async ({ rejectCode, rejectMessage, returnTier }) => {
    const starts = [], turns = [], events = [], threadId = `fast-thread-${++serial}`;
    const child = memoryServer(({ id, method, params }, send) => {
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.173.0' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'Required threadId' } });
      } else if (method === 'thread/start') {
        starts.push(params.serviceTier);
        if (rejectCode && params.serviceTier === 'fast') {
          send({ id, error: { code: rejectCode, message: rejectMessage } });
          return;
        }
        send({ id, result: { thread: { id: threadId }, cwd, model: params.model, reasoningEffort: 'high',
          serviceTier: returnTier ?? params.serviceTier, sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
      } else if (method === 'turn/start') {
        turns.push(params.serviceTier);
        const turn = { id: 'turn-1', status: 'inProgress', items: [] };
        send({ id, result: { turn } });
        send({ method: 'turn/started', params: { turn } });
        send({ method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } });
      } else send({ id, result: {} });
    });
    const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
    const session = factory.create({ owner: 'gui', cwd, model: 'gpt-6.2-sol', effort: 'high', fast: true, env: {} }, event => events.push(event));
    t.after(() => session.close());
    return { session, starts, turns, events };
  };

  // Silent fallback: server answers serviceTier: 'default' on thread/start, while chosen fast stays stored for the next turn.
  const silent = await runCase({ returnTier: 'default' });
  await silent.session.start();
  const silentRouting = silent.events.find(event => event.type === 'routing.updated').payload;
  assert.deepEqual([silentRouting.declared.fast, silentRouting.effective.fast, silentRouting.reason], [true, false, 'fast_unsupported']);
  await silent.session.send({ clientMessageId: 'm1', text: 'hello' });
  assert.deepEqual(silent.turns, ['fast']);

  // RPC -32600 / -32602 serviceTier rejection retries once with 'default', never exposes raw server text, and retries chosen fast next turn.
  for (const [code, message] of [[-32600, 'Invalid request: unknown variant `fast` secret'], [-32602, 'Unsupported serviceTier fast for model']]) {
    const retried = await runCase({ rejectCode: code, rejectMessage: message });
    await retried.session.start();
    assert.deepEqual(retried.starts, ['fast', 'default']);
    const routing = retried.events.find(event => event.type === 'routing.updated').payload;
    assert.deepEqual([routing.declared.fast, routing.effective.fast, routing.reason], [true, false, 'fast_unsupported']);
    assert.equal(JSON.stringify(retried.events).includes(message), false);
    await retried.session.send({ clientMessageId: 'm2', text: 'hello' });
    assert.deepEqual(retried.turns, ['fast']);
  }

  // Unrelated -32600 error does not retry thread/start.
  const unrelated = await runCase({ rejectCode: -32600, rejectMessage: 'Invalid request: bad model' });
  await assert.rejects(unrelated.session.start(), { code: -32600 });
  assert.deepEqual(unrelated.starts, ['fast']);
});

test('busy routing cancels approval and waits for the old turn before starting a new one on the latest seat', { timeout: 5000 }, async t => {
  const cwd = os.tmpdir(), events = [], wire = [], interrupted = Promise.withResolvers(), threadId = 'switch';
  const initial = { model: 'initial', effort: 'high', fast: false };
  const child = memoryServer(({ id, method, params }, send) => {
    if (!method) return;
    if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.173.0' } });
    if (method === 'thread/start') return send({ id, result: { thread: { id: threadId }, cwd, model: initial.model, reasoningEffort: initial.effort,
      serviceTier: 'default', sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
    if (!params?.threadId) return send({ id, error: { code: -32602 } });
    wire.push({ method, params });
    if (method === 'turn/start') return send({ id, result: { turn: { id: params.clientUserMessageId } } });
    send({ id, result: {} });
    if (method === 'turn/interrupt') interrupted.resolve(send);
  });
  const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
  const session = factory.create({ owner: 'gui', cwd, ...initial, env: {} }, event => events.push(event));
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'one', text: 'first' });
  const approval = { id: 'ask', method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'one', command: 'test' } };
  child.stdout.write(JSON.stringify(approval) + '\n');
  const { requestId } = events.findLast(event => event.type === 'request.opened').payload;
  await session.applyRouting(initial);
  assert.equal(session.snapshot().state, 'waiting');
  const first = session.applyRouting({ ...initial, effort: 'low' });
  const notify = await interrupted.promise;
  assert.throws(() => session.answer(requestId, { decision: 'allow' }), /request_expired/);
  const sent = session.send({ clientMessageId: 'two', text: 'second' });
  const target = { model: 'latest', effort: 'medium', fast: true };
  const latest = session.applyRouting(target);
  assert.deepEqual(wire.map(row => row.method), ['turn/start', 'turn/interrupt']);
  notify({ method: 'turn/completed', params: { threadId, turn: { id: 'one', status: 'completed' } } });
  await Promise.all([first, latest, sent]);
  assert.deepEqual(wire.map(row => row.method), ['turn/start', 'turn/interrupt', 'thread/settings/update', 'turn/start']);
  assert.partialDeepStrictEqual(wire.at(-1).params, { model: 'latest', effort: 'medium', serviceTier: 'fast' });
  assert.equal(events.find(event => event.type === 'turn.completed').payload.status, 'interrupted');
  notify({ method: 'thread/settings/updated', params: { threadId, turnId: 'one', threadSettings: { ...target, serviceTier: 'default' } } });
  assert.deepEqual(events.findLast(event => event.type === 'routing.updated').payload.effective, target);
  const threadSettings = { model: 'initial', effort: 'high', serviceTier: 'default' };
  const beforeMismatch = events.length;
  notify({ method: 'thread/settings/updated', params: { threadId, threadSettings } });
  assert.deepEqual(events.slice(beforeMismatch).filter(e => e.type === 'routing.updated').map(e => e.payload.reason),
    ['fast_unsupported', 'effort_mismatch', 'model_mismatch']);
  notify({ method: 'thread/settings/updated', params: { threadId, threadSettings: { ...target, serviceTier: 'fast' } } });
  assert.deepEqual([events.findLast(event => event.type === 'routing.updated').payload.effective,
    events.findLast(event => event.type === 'routing.updated').payload.reason], [target, null]);
  notify({ method: 'turn/completed', params: { threadId, turn: { id: 'two', status: 'completed' } } });
});

function tierSessions(t) {
  const cwd = os.tmpdir();
  let serial = 0;
  return async ({ startTier, settingsTiers = [], fast = true }) => {
    const turns = [], events = [], threadId = `null-tier-${++serial}`;
    const child = memoryServer(({ id, method, params }, send) => {
      if (method === 'initialize') send({ id, result: { userAgent: 'codex/0.173.0' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
        send({ id, error: { code: -32602, message: 'Required threadId' } });
      } else if (method === 'thread/start') {
        const result = { thread: { id: threadId }, cwd, model: params.model, reasoningEffort: 'high',
          sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' };
        if (startTier !== 'omit') result.serviceTier = startTier;
        send({ id, result });
      } else if (method === 'thread/settings/update') {
        for (const serviceTier of settingsTiers) {
          const threadSettings = { model: params.model, effort: params.effort, serviceTier };
          send({ method: 'thread/settings/updated', params: { threadId, threadSettings } });
        }
        send({ id, result: {} });
      } else if (method === 'turn/start') {
        turns.push(params.serviceTier);
        const turn = { id: `turn-${turns.length}`, status: 'inProgress', items: [] };
        send({ id, result: { turn } });
        send({ method: 'turn/started', params: { turn } });
        send({ method: 'turn/completed', params: { turn: { ...turn, status: 'completed' } } });
      } else send({ id, result: {} });
    });
    const factory = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {} });
    const session = factory.create({ owner: 'gui', cwd, model: 'gpt-6.2-sol', effort: 'high', fast, env: {} }, event => events.push(event));
    t.after(() => session.close());
    await session.start();
    return { session, turns, events };
  };
}

for (const [settingsTiers, expectedRouting, nextTier] of [
  [['default', 'fast'], [true, null], 'fast'],
  [['default'], [false, 'fast_unsupported'], 'fast'],
]) test(`Codex reports ${settingsTiers.join(' then ')} before the settings reply and keeps ${nextTier} on the next turn`, async t => {
  const { session, events, turns } = await tierSessions(t)({ startTier: 'default', settingsTiers, fast: false });
  await session.applyRouting({ model: 'gpt-6.2-sol', effort: 'high', fast: true });
  const { effective, reason } = events.findLast(event => event.type === 'routing.updated').payload;
  assert.deepEqual([effective.fast, reason], expectedRouting);
  await session.send({ clientMessageId: 'after-update', text: 'hello' });
  assert.deepEqual(turns, [nextTier]);
});

test('Codex treats serviceTier: null and omitted serviceTier as unstated (null), never fast_unsupported', async t => {
  const openSession = tierSessions(t);
  // Explicit serviceTier: null on thread/start leaves effective.fast null and keeps chosen fast on subsequent turns.
  const startedNull = await openSession({ startTier: null });
  const startRouting = startedNull.events.findLast(event => event.type === 'routing.updated').payload;
  assert.deepEqual([startRouting.declared.fast, startRouting.effective.fast, startRouting.reason], [true, null, null]);
  await startedNull.session.send({ clientMessageId: 'n1', text: 'hello' });
  assert.deepEqual(startedNull.turns, ['fast']);

  // Explicit serviceTier: null on thread/settings/updated also leaves effective.fast null and keeps chosen fast.
  const updatedNull = await openSession({ startTier: 'default', settingsTiers: [null], fast: false });
  await updatedNull.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'high', fast: true });
  const updateRouting = updatedNull.events.findLast(event => event.type === 'routing.updated').payload;
  assert.deepEqual([updateRouting.declared.fast, updateRouting.effective.fast, updateRouting.reason], [true, null, null]);
  await updatedNull.session.send({ clientMessageId: 'n2', text: 'hello' });
  assert.deepEqual(updatedNull.turns, ['fast']);

  // Omitted serviceTier key (older protocol) also leaves effective.fast null and keeps chosen fast.
  const omitted = await openSession({ startTier: 'omit', settingsTiers: [undefined] });
  const startOmit = omitted.events.findLast(event => event.type === 'routing.updated').payload;
  assert.deepEqual([startOmit.declared.fast, startOmit.effective.fast, startOmit.reason], [true, null, null]);
  await omitted.session.applyRouting({ model: 'gpt-6.2-sol', effort: 'high', fast: true });
  const updateOmit = omitted.events.findLast(event => event.type === 'routing.updated').payload;
  assert.deepEqual([updateOmit.declared.fast, updateOmit.effective.fast, updateOmit.reason], [true, null, null]);
  await omitted.session.send({ clientMessageId: 'n3', text: 'hello' });
  assert.deepEqual(omitted.turns, ['fast']);
});

test("a role's completed finish_role is told as handed back; a refused or failed one, another tool and an owner's session say nothing", () => {
  const item = { type: 'mcpToolCall', id: 'finish', server: 'agentrix_role', tool: 'finish_role', status: 'completed', result: { content: [] } };
  const told = (spec, value) => {
    const events = [];
    createEvents(spec, event => events.push(event), () => 0).notification('item/completed', { turnId: 'turn-1', item: value });
    return events.filter(event => event.type === 'role.handed_back').map(({ turnId, payload }) => ({ turnId, ...payload }));
  };
  const role = { owner: 'dispatch', runtimeSessionId: 'r' };
  assert.deepEqual(told(role, item), [{ turnId: 'turn-1', callId: 'finish', tool: 'finish_role' }]);
  for (const other of [{ ...item, result: { content: [], isError: true } }, { ...item, status: 'failed' }, { ...item, error: { message: 'refused' } },
    { ...item, tool: 'my_task' }, { ...item, server: 'other' }]) assert.deepEqual(told(role, other), [], JSON.stringify(other));
  assert.deepEqual(told({ owner: 'gui', runtimeSessionId: 'o' }, item), []);
});

test('turn/steer -32602 fallback preserves the prior clientMessageId for synthetic turn/completed and avoids resetLimit race', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-steer-reset-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const startedInputs = [], events = [];
  let steerAttempts = 0, resets = 0, releaseSecondTurn, secondTurnSent = Promise.withResolvers();
  const child = memoryServer(({ id, method, params }, send) => {
    if (method === 'initialize') return send({ id, result: { userAgent: 'codex/0.170.0', platformFamily: 'unix' } });
    if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params?.threadId) {
      return send({ id, error: { code: -32602, message: 'missing threadId' } });
    }
    if (method === 'thread/start') {
      return send({ id, result: { thread: { id: 't-steer' }, cwd,
        sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' } });
    }
    if (method === 'turn/start') {
      startedInputs.push(params.clientUserMessageId);
      const turn = { id: `turn-${startedInputs.length}`, status: 'inProgress', items: [] };
      const reply = () => { send({ id, result: { turn } }); send({ method: 'turn/started', params: { turn } }); };
      if (startedInputs.length === 2) { releaseSecondTurn = reply; secondTurnSent.resolve(); return; }
      return reply();
    }
    if (method === 'turn/steer') { steerAttempts++; return send({ id, error: { code: -32602, message: 'turn already ended' } }); }
    if (method === 'thread/read') return send({ id, result: { thread: { id: 't-steer', status: { type: 'idle' } } } });
    if (method === 'thread/turns/list') {
      return send({ id, result: { data: [{ id: 'turn-1', status: 'failed', items: [], error: { codexErrorInfo: 'usageLimitExceeded' } }] } });
    }
    send({ id, result: {} });
  });
  const resetDone = Promise.withResolvers();
  const runtime = createCodexRuntime({
    resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {},
    resetAtLimit: async () => {
      resets++;
      await secondTurnSent.promise;
      queueMicrotask(() => resetDone.resolve());
      return { status: 'redeemed', outcome: 'reset', remaining: 1, confirmed: true };
    },
  }).create({ owner: 'gui', cwd, env: { CODEX_HOME: cwd } }, event => events.push(event));
  t.after(() => runtime.close());
  await runtime.start();
  await runtime.send({ clientMessageId: 'msg-1', text: 'first' });
  const secondPromise = runtime.send({ clientMessageId: 'msg-2', text: 'second' });
  // resetAtLimit resolves while msg-2's turn/start is still in flight; startingTurn blocks a duplicate msg-1 retry.
  await resetDone.promise;
  await Promise.resolve();
  assert.deepEqual(startedInputs, ['msg-1', 'msg-2']);
  releaseSecondTurn();
  const second = await secondPromise;
  assert.equal(second.status, 'delivered');
  assert.equal(steerAttempts, 1);
  assert.equal(resets, 1);
  assert.deepEqual(startedInputs, ['msg-1', 'msg-2']);
  assert.deepEqual(events.filter(e => e.type === 'turn.started').map(e => e.payload.clientMessageId), ['msg-1', 'msg-2']);
});

test('events filter empty deltas and empty item/started, keep head-prefix cap, and avoid O(N^2) multi-summary copies', () => {
  const seen = [], captured = [];
  const events = createEvents({ projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, e => seen.push(e), () => 1, null, x => x, null,
    (_turnId, _itemId, info) => captured.push(info));
  events.notification('item/started', { item: { id: 'm1', type: 'agentMessage', text: '' } });
  events.notification('item/started', { item: { id: 'p1', type: 'plan', text: '' } });
  events.notification('item/started', { item: { id: 'r1', type: 'reasoning', summary: [] } });
  events.notification('item/agentMessage/delta', { itemId: 'm1', delta: '' });
  assert.equal(seen.length, 0);

  // Multi-summaryIndex reasoning stops at 256 KiB head-prefix and merges only in snapshot/completed.
  const limit = 256 * 1024;
  events.notification('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 0, delta: 'a'.repeat(limit - 10) });
  events.notification('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 1, delta: '1234567890EXTRA' });
  const beforeCap = seen.length;
  for (let i = 0; i < 200; i++) events.notification('item/reasoning/summaryTextDelta', { itemId: 'r1', summaryIndex: 2, delta: 'ignored' });
  assert.equal(seen.length, beforeCap, 'deltas past 256 KiB emit nothing');
  const expectedReasoning = 'a'.repeat(limit - 10) + '\n' + '123456789';
  assert.equal(events.snapshot().items.find(item => item.itemId === 'r1').content.text, expectedReasoning);
  events.notification('item/completed', { item: { id: 'r1', type: 'reasoning', summary: ['a'.repeat(limit - 10), '1234567890EXTRA', 'more'] } });
  assert.equal(events.snapshot().items.find(item => item.itemId === 'r1').content.text, expectedReasoning);

  // Agent message head-prefix stays identical across deltas and completion while captureReply keeps full text.
  events.notification('item/agentMessage/delta', { itemId: 'm1', delta: 'H'.repeat(limit - 2) });
  events.notification('item/agentMessage/delta', { itemId: 'm1', delta: '12TAIL' });
  events.notification('item/agentMessage/delta', { itemId: 'm1', delta: 'MORE' });
  const expectedMsg = 'H'.repeat(limit - 2) + '12';
  assert.equal(events.snapshot().items.find(item => item.itemId === 'm1').content.text, expectedMsg);
  assert.equal(captured.map(c => c.text).join(''), 'H'.repeat(limit - 2) + '12TAILMORE');
  events.notification('item/completed', { item: { id: 'm1', type: 'agentMessage', text: 'H'.repeat(limit - 2) + '12TAILMORE' } });
  assert.equal(events.snapshot().items.find(item => item.itemId === 'm1').content.text, expectedMsg);
});
