const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { temporary, session, recordEvents } = require('./helpers/agy-runtime.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { refusedMessage, UNSENT } = require('../electron/features/agy-acp/failure-words.cjs');
const { runtimeFiles } = require('../integration/dispatch.cjs');

const SESSION = '670f1895-da18-4940-b596-4e80e0c3c387', NEON = 'gemini-4-neon', CARBON = 'gemini-4-carbon';
const DONE = { stopReason: 'end_turn', usage: { outputTokens: 3 } };
const refused = (message, code = -32603) => ({ error: { code, message } });

// A session on a scripted agy: `answer(message)` gives { result }, { error } or null for no answer yet.
async function open(t, answer, spec = {}, create = session) {
  const child = Object.assign(new EventEmitter(), { pid: 1000, stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null }), written = [];
  const say = message => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const choices = value => [{ id: 'model', currentValue: value, options: [NEON, CARBON].map(value => ({ value })) }];
  const usual = { initialize: () => ({ protocolVersion: 1 }), 'session/new': () => ({ sessionId: SESSION, configOptions: choices(NEON) }),
    'session/set_config_option': ({ value }) => ({ configOptions: choices(value) }) };
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const message of bytes.toString().trim().split('\n').map(JSON.parse)) {
      written.push(message);
      const reply = answer(message);
      if (reply) say({ id: message.id, ...reply });
      else if (reply === undefined && usual[message.method]) say({ id: message.id, result: usual[message.method](message.params) });
    }
    done();
  } });
  const dir = await temporary(t);
  const { runtime, events } = create(dir, { owner: 'gui', permissions: 'ask', geminiDir: dir, runtimeSessionId: SESSION, ...spec },
    { resolveExecutable: () => 'agy', spawnProcess: () => child, stopChild: async () => {} });
  t.after(() => runtime.close());
  await runtime.start();
  const send = (id, text = id) => runtime.send({ text, clientMessageId: id });
  const receipts = id => events.all.filter(({ type, payload }) => type === 'input.receipt' && payload.clientMessageId === id).map(event => event.payload);
  const ends = () => events.all.filter(event => event.type === 'turn.completed').map(event => event.payload);
  const ended = () => events.wait(event => event.type === 'turn.completed');
  const prompts = () => written.filter(row => row.method === 'session/prompt');
  return { runtime, events, child, say, send, receipts, ends, ended, prompts };
}
const promptAnswer = reply => ({ method }) => method === 'session/prompt' ? reply() : undefined;

// The first words of each are in the text of the installed agy 1.6 program.
const CAUSES = [
  ['authentication expired; please sign in again', 'Antigravity 的登录已失效。请在系统终端运行 agy 重新登录后再试。'],
  ['Individual quota reached. Resets in 3h20m. (code 429)', 'Antigravity 的用量已达上限（Resets in 3h20m）。请等额度恢复，或换一个模型再试。'],
  ['You have exhausted your quota on this model.', 'Antigravity 的用量已达上限。请等额度恢复，或换一个模型再试。'],
  ['Too many requests', 'Antigravity 的请求太频繁，暂时受到限制。请稍等片刻再试。'],
  ['Our servers are experiencing high traffic right now, please try again in a minute.', 'Antigravity 的服务繁忙。请稍等片刻，或换一个模型再试。'],
  ['token refresh failed due to network error: dial tcp: lookup oauth2.googleapis.com: no such host', '连不上 Antigravity 的服务。请检查网络或代理后再试。'],
  [`The requested model ${NEON} is not available for this account.`, '所选模型在 Antigravity 中不可用。请换一个模型再试。'],
  ['Internal error', 'Antigravity 没有接收这条消息，也没有说明原因。请再发送一次。'],
];

test('a refused prompt’s receipt says the same sentence as its turn, for each cause', async t => {
  const replies = CAUSES.map(([message]) => refused(message));
  const { events, send, receipts, ended } = await open(t, promptAnswer(() => replies.shift()));
  for (const [index, [, expected]] of CAUSES.entries()) {
    const end = ended(), id = 'm' + index;
    await send(id);
    const { status, message, error } = (await end).payload;
    assert.deepEqual([status, message, error], ['failed', expected, expected]);
    assert.deepEqual(receipts(id).at(-1), { clientMessageId: id, status: 'rejected', reason: expected });
    assert.deepEqual(await send(id), receipts(id).at(-1), 'asked again, the answer keeps its reason');
  }
  assert.deepEqual(events.all.filter(event => !validEvent(event)), []);
});

test('a server’s sign-in and network are named as the server’s, and a login refusal of the protocol is one', () => {
  const refusal = (serverMessage, code = -32603) => Object.assign(new Error('rpc_rejected'), { code, serverMessage });
  const words = (...args) => refusedMessage(refusal(...args), { kind: 'ssh' });
  assert.equal(words('Login needed', 'agy_auth_required'), '远端主机上 Antigravity 的登录已失效。请在远端主机运行 agy 重新登录后再试。');
  assert.equal(words('network issue connecting to the server', 'agy_auth_required'), '远端主机连不上 Antigravity 的服务。请检查它的网络或代理后再试。');
});

test('words with no fixed sentence are masked: no host, address, model or path', () => {
  const said = `Bad reply from https://api.example.com/v1?key=abcd1234efgh for ${NEON}-high via proxy.example.net:8080 in /srv/work/x`;
  const message = refusedMessage(Object.assign(new Error('rpc_rejected'), { code: -32603, serverMessage: said }), {});
  assert.equal(message, 'Google Antigravity CLI（agy）拒绝了请求：Bad reply from <host> for <model> via <host> in <path>');
});

test('a message Agentrix could not hand over says so, never a code', () => {
  const words = code => refusedMessage(Object.assign(new Error(code), { code }), {});
  assert.equal(words('write_failed'), '和 Antigravity 的连接断开了，这条消息没有发出。请再发送一次。');
  assert.equal(words('frame_limit'), '这条消息太大，没有发给 Antigravity。请减少图片或文字后再发送。');
  assert.equal(words('EACCES'), 'Antigravity 没有接收这条消息，也没有说明原因。请再发送一次。');
});

test('a lost process tells the turn it may have run and the waiting message that it was not sent', async t => {
  const { child, events, send, receipts, ends, runtime } = await open(t, promptAnswer(() => null));
  await send('sent');
  await send('waiting');
  await events.wait(event => event.payload.status === 'delivered');
  child.stdin.emit('error', Object.assign(new Error('gone'), { code: 'EPIPE' }));
  const lost = '和 Antigravity 的连接断开了，这条消息可能已经处理。请先查看结果，再决定要不要重发。';
  assert.partialDeepStrictEqual(ends(), [{ status: 'unknown', terminalReason: 'write_failed', message: lost, error: lost }]);
  assert.deepEqual(receipts('sent').at(-1), { clientMessageId: 'sent', status: 'unknown' });
  const unsent = '和 Antigravity 的连接断开了，这条消息没有发出。请再发送一次。';
  for (const answer of [receipts('waiting').at(-1), await send('waiting')]) assert.deepEqual(answer, { clientMessageId: 'waiting', status: 'rejected', reason: unsent });
  assert.equal((await send('later')).reason, unsent);
  await runtime.close();
  assert.equal((await send('closed')).reason, 'session_closed');
});

test('a role on a server, whose files leave the owner’s sentences out, ends with its codes and gives every message back with a reason', async t => {
  const install = path.join(await temporary(t), 'electron'), carried = JSON.parse(JSON.stringify(runtimeFiles()));
  for (const file of ['failure-words', 'replay-transcript', 'catalog']) assert.ok(!(`features/agy-acp/${file}.cjs` in carried), file);
  for (const [name, content] of Object.entries(carried)) {
    fs.mkdirSync(path.dirname(path.join(install, name)), { recursive: true });
    fs.writeFileSync(path.join(install, name), content);
  }
  const { createAgyRuntime } = require(path.join(install, 'features/agy-acp/index.cjs')), { startupMessage } = require(path.join(install, 'features/agy-acp/messages.cjs'));
  const role = answer => open(t, answer, { owner: 'dispatch' }, (dataDir, spec, options) => {
    const events = recordEvents();
    return { events, runtime: createAgyRuntime({ dataDir, ...options }).create({ cwd: dataDir, projectId: 'project', terminalId: 'terminal', ...spec }, events.emit) };
  });
  const codes = ['rpc_rejected', 'spend_limit', 'spend_limit', 'rate_limited', 'rpc_rejected', 'rpc_rejected', 'rpc_rejected', 'rpc_rejected'];
  const replies = [...CAUSES.map(([message]) => refused(message)), refused('could not read the quota: dial tcp: i/o timeout'), { result: { stopReason: 'refusal' } }];
  const f = await role(promptAnswer(() => replies.shift()));
  for (const [index, code] of [...codes, 'rpc_rejected', 'refusal'].entries()) {
    const end = f.ended(), id = 'm' + index;
    await f.send(id);
    assert.partialDeepStrictEqual((await end).payload, { status: 'failed', terminalReason: code, error: code });
    if (code !== 'refusal') assert.ok(f.receipts(id).at(-1).reason, 'a rejected message has a reason');
  }
  assert.equal(f.receipts('m7').at(-1).reason, 'input_rejected', 'agy gave none');
  assert.deepEqual(f.events.all.filter(event => event.type !== 'worker.activity' && !validEvent(event)), []);
  for (const [stop, reason] of [[({ runtime }) => runtime.interrupt(), 'input_rejected'],
    [({ child }) => child.stdin.emit('error', Object.assign(new Error('gone'), { code: 'EPIPE' })), 'worker_ended']]) {
    const busy = await role(promptAnswer(() => null));
    await busy.send('running');
    await busy.send('waiting');
    await busy.events.wait(event => event.payload.status === 'delivered');
    await stop(busy);
    assert.deepEqual(busy.receipts('waiting').at(-1), { clientMessageId: 'waiting', status: 'rejected', reason });
  }
  const rejected = Object.assign(new Error('rpc_rejected'), { code: -32603, serverMessage: 'dial tcp: no such host' });
  assert.equal(startupMessage(rejected, { kind: 'ssh' }), 'Google Antigravity CLI（agy）拒绝了请求：dial tcp: no such host');
});

test('a turn agy stops early or leaves unconfirmed says so and what to do', async t => {
  const stops = ['max_tokens', 'max_turn_requests', 'refusal', '', 'end_turn'], replies = stops.map(stopReason => ({ result: { stopReason } }));
  const { send, ended, ends } = await open(t, promptAnswer(() => replies.shift()));
  for (const stop of stops) { const end = ended(); await send('m' + stop); await end; }
  assert.deepEqual(ends().map(end => end.status), ['failed', 'failed', 'failed', 'failed', 'unknown']);
  for (const { message, error } of ends()) {
    assert.match(message, /Antigravity.*。.*。$/);
    assert.ok(error === null || error === message);
    assert.doesNotMatch(message, /[a-z]_[a-z]/);
  }
});

test('a stop gives the waiting message back with the reason', async t => {
  const { runtime, send, receipts } = await open(t, promptAnswer(() => null));
  await send('running');
  await send('waiting');
  await runtime.interrupt();
  assert.equal(receipts('waiting').at(-1).reason, '本轮已停止，这条消息没有发给 Antigravity。需要时请再发送一次。');
});

test('a message sent during a model change is held and goes on the new model, and any number may wait', async t => {
  let release;
  const { runtime, say, send, receipts, ended, prompts } = await open(t, message => {
    if (message.method === 'session/set_config_option') {
      release = () => say({ id: message.id, result: { configOptions: [{ id: 'model', currentValue: CARBON, options: [{ value: CARBON }] }] } });
      return null;
    }
    return message.method === 'session/prompt' ? { result: DONE } : undefined;
  });
  const changed = runtime.setModelOptions({ model: CARBON });
  for (let index = 0; index < 40; index++) assert.equal((await send('m' + index)).status, 'queued');
  assert.equal(prompts().length, 0);
  const end = ended();
  release();
  await changed;
  await end;
  assert.deepEqual(receipts('m0').map(receipt => receipt.status), ['queued', 'delivered', 'consumed']);
});

test('messages behind an answer wait for a model change, and a refused change, a stop or a close gives them back with the reason', async t => {
  const ways = [
    [({ say }, id) => say({ id, ...refused('no') }), UNSENT.settings],
    [({ runtime }) => runtime.interrupt(), UNSENT.stopped],
    [({ runtime }) => runtime.close(), 'session_closed'],
  ];
  for (const [end, reason] of ways) {
    const asked = Promise.withResolvers();
    let prompt;
    const f = await open(t, ({ id, method, params }) => {
      if (method === 'session/prompt') { prompt = id; return null; }
      if (method === 'session/cancel') return void queueMicrotask(() => f.say({ id: prompt, result: { stopReason: 'cancelled' } }));
      if (method !== 'session/set_config_option' || params.value !== CARBON) return undefined;
      asked.resolve(id);
      return null;
    });
    await f.send('running');
    await f.events.wait(event => event.payload.status === 'delivered');
    for (const id of ['one', 'two']) await f.send(id);
    const changed = f.runtime.applyRouting({ model: CARBON }).catch(() => {}), change = await asked.promise;
    for (const id of ['one', 'two']) assert.deepEqual(f.receipts(id).map(receipt => receipt.status), ['queued'], 'held during the change');
    await end(f, change);
    if (reason === UNSENT.stopped) f.say({ id: change, result: { configOptions: [{ id: 'model', currentValue: CARBON, options: [{ value: CARBON }] }] } });
    await changed;
    for (const id of ['one', 'two']) assert.deepEqual(f.receipts(id).slice(1), [{ clientMessageId: id, status: 'rejected', reason }]);
    assert.equal(f.prompts().length, 1);
  }
});

test('a start that fails says a sentence in its error event', async t => {
  const dir = await temporary(t), { runtime, events } = session(dir, { owner: 'gui', geminiDir: dir }, { resolveExecutable: () => null });
  await assert.rejects(runtime.start(), { code: 'agy_cli_required' });
  const { code, message } = events.all.find(event => event.type === 'error').payload;
  assert.equal(code, 'agy_cli_required');
  assert.equal(message, '未找到 Google Antigravity CLI（agy）。');
});
