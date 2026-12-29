const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createCodexRuntime } = require('../electron/features/codex-app-server/index.cjs');
const { createEvents, turnCompletion } = require('../electron/features/codex-app-server/events.cjs');
const { createFailureWords } = require('../electron/features/codex-app-server/failure-words.cjs');

const NOW = new Date(2026, 5, 1, 20, 0).getTime();
const reasons = ({ kind = 'local', clean = text => text, resetsAtMs = null } = {}) =>
  createFailureWords({ spec: { kind }, clean, now: () => NOW, resetsAt: () => resetsAtMs, translate: text => text });
const said = (codexErrorInfo, message = 'raw words', facts) =>
  turnCompletion({ status: 'failed', error: { codexErrorInfo, message } }, null, reasons(facts).failure);
const words = (...args) => said(...args).message;

test('a failed turn says what happened and what to do, and its class stays as it was', () => {
  for (const [info, text] of [['unauthorized'], [{ responseTooManyFailedAttempts: { httpStatusCode: 401 } }], ['other', 'unexpected status 401 Unauthorized: x']]) {
    assert.match(words(info, text), /^Codex .*codex login/);
  }
  assert.match(words('unauthorized', '', { kind: 'ssh' }), /服务器.*codex login/);
  for (const [info, text] of [[{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }], [{ responseTooManyFailedAttempts: {} }, 'exceeded retry limit, last status: 429 Too Many Requests']]) {
    assert.equal(words(info, text), 'Codex 请求受到限流。请稍后重新发送。');
    assert.equal(words(info, text, { resetsAtMs: NOW + 36 * 60000 }), 'Codex 请求受到限流，约 20:36 恢复。请到时重新发送。');
  }
  assert.match(words('rateLimitExceeded', '', { resetsAtMs: NOW + 48 * 3600000 }), /约 6\/3 20:00 恢复/);
  for (const code of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected']) assert.match(words({ [code]: { httpStatusCode: 502 } }), /^Codex .*网络和代理/);
  for (const code of ['serverOverloaded', 'modelNotFound', 'badRequest', 'usageLimitExceeded', 'activeTurnNotSteerable']) {
    assert.match(words(code), /^Codex .+。.*请.+。$/); assert.doesNotMatch(words(code), /raw words/);
  }
  assert.equal(said({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }).terminalReason, 'responseTooManyFailedAttempts');
  assert.deepEqual([turnCompletion({ status: 'completed' }).message, turnCompletion({ status: 'interrupted' }).message], ['本轮已完成。', '本轮已中断。']);
});

test('a class without fixed words shows the provider’s own text: masked, on one line, cut', () => {
  const text = 'unexpected status 400 Bad Request: {"detail":"The \'x-1\' model is not supported\\nfor this account."}, url: https://api.example.test/v1';
  assert.equal(words('other', text), "Codex 报告了错误：The 'x-1' model is not supported for this account. 请按提示处理后重新发送。");
  assert.match(words('newClass', 'Try another plan'), /：Try another plan。 请/);
  const hidden = words('other', 'Failed for org-1a2b3c4d5e at https://user:pw@api.example.test/x '
    + `via proxy.example.com in ${path.join(os.homedir(), '.codex')} for me@example.com with own-secret-value`,
    { clean: value => value.replace('own-secret-value', '<secret>') });
  for (const secret of ['1a2b3c4d5e', 'example', os.homedir(), 'me@', 'own-secret-value']) assert.ok(!hidden.includes(secret), hidden);
  assert.ok(words('other', 'long '.repeat(500)).length < 260);
  assert.match(words('other', ''), /^Codex 没有说明.*请重新发送。$/); assert.match(words('constructor', null), /^Codex 没有说明/);
});

test('nothing raw of a compaction that failed reaches the owner, in the error or at the turn’s end', () => {
  const rows = [], words = reasons(), error = { codexErrorInfo: 'other', message: 'private server text' };
  const events = createEvents({}, row => rows.push(row), () => 1, undefined, undefined, null, undefined, globalThis, words.explain);
  const end = () => turnCompletion({ status: 'failed', error }, null, failed => words.failure(failed, events.compactionFailed())).message;
  events.beginTurn(); events.notification('item/started', { item: { id: 'c', type: 'contextCompaction' } });
  assert.match(end(), /^Codex 压缩上下文失败。请/);
  events.notification('error', { error, willRetry: false }); events.notification('error', { error, willRetry: false });
  assert.match(end(), /^Codex 压缩上下文失败。请/); assert.doesNotMatch(JSON.stringify(rows), /private/);
  events.beginTurn(true); assert.match(end(), /^Codex 压缩上下文失败。请/, 'the turn of a /compact');
  events.beginTurn(); events.notification('error', { error, willRetry: false });
  assert.match(rows.at(-1).payload.message, /private server text/); assert.match(end(), /private server text/);
});

// answer(message, reply) answers a request itself when it returns true.
async function session(t, { answer, ...spec } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-reasons-')), events = [], child = new EventEmitter();
  const write = value => child.stdout.write(JSON.stringify(value) + '\n');
  const role = spec.owner === 'dispatch', turns = [];
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.stdin = new Writable({ write(bytes, _encoding, done) {
    for (const line of String(bytes).trim().split('\n')) {
      const { id, method, params = {} } = JSON.parse(line), reply = value => write({ id, ...value });
      if (id === undefined) continue;
      if (method === 'initialize') reply({ result: { userAgent: 'codex/0.180.0' } });
      else if (['thread/resume', 'turn/start', 'turn/steer', 'turn/interrupt'].includes(method) && !params.threadId) reply({ error: { code: -32602, message: 'missing threadId' } });
      else if (method === 'thread/start') reply({ result: { thread: { id: 'thread', status: { type: 'idle' } }, cwd, model: 'model-a', reasoningEffort: 'medium',
        sandbox: { type: 'dangerFullAccess' }, approvalPolicy: role ? 'untrusted' : 'never', approvalsReviewer: 'user' } });
      else if (answer?.({ method, params }, reply)) continue;
      else if (method === 'turn/start') { turns.push(params); reply({ result: { turn: { id: `turn-${turns.length}`, status: 'inProgress', items: [] } } }); }
      else reply({ result: {} });
    }
    done();
  } });
  const runtime = createCodexRuntime({ resolveExecutable: async () => 'fake-only', spawnProcess: () => child, stopChild: async () => {}, now: () => NOW })
    .create({ owner: 'gui', cwd, env: { CODEX_HOME: cwd }, ...spec }, event => events.push(event));
  t.after(async () => { await runtime.close(); fs.rmSync(cwd, { recursive: true, force: true }); });
  await runtime.start();
  return { runtime, events, turns, child, notify: (method, params) => write({ method, params: { threadId: 'thread', ...params } }),
    receipt: () => events.findLast(event => event.type === 'input.receipt').payload };
}
const refusing = error => ({ answer: ({ method }, reply) => method === 'turn/start' && (reply({ error }), true) });

test('a message Codex refuses comes back with its reason, in the answer and the receipt alike', async t => {
  for (const [error, reason] of [[{ code: -32602, message: 'Input is too long\nfor model-a' }, /^Codex 没有接受这条消息：Input is too long for model-a。 请/],
    [{ code: -32000, message: 'Not logged in' }, /codex login/],
    [{ code: -32000, message: 'HTTP 429 Too Many Requests' }, /受到限流/], [{ code: -32000 }, /^Codex 没有接受这条消息.*请重新发送。$/],
    [{ code: -32000, message: 'bad config my_token="abc def"' }, /bad config my_token="<secret>"/]]) {
    const f = await session(t, refusing(error)), sent = await f.runtime.send({ clientMessageId: 'one', text: 'hello' });
    assert.equal(sent.status, 'rejected'); assert.match(sent.reason, reason);
    assert.deepEqual(f.receipt(), { clientMessageId: 'one', status: 'rejected', reason: sent.reason });
  }
});

test('a role’s message refused with -32602 still says its worker ended; any other refusal says why', async t => {
  const role = error => session(t, { owner: 'dispatch', ...refusing(error) });
  const ended = await role({ code: -32602, message: 'no active turn' });
  assert.deepEqual(await ended.runtime.send({ clientMessageId: 'one', text: 'hello' }), { clientMessageId: 'one', status: 'rejected', reason: 'worker_ended' });
  assert.equal(ended.receipt().reason, 'worker_ended');
  const other = await role({ code: -32000, message: 'Quota rule' });
  assert.match((await other.runtime.send({ clientMessageId: 'one', text: 'hello' })).reason, /Quota rule/);
});

test('a stop, or a connection lost before the message was written, is told as such', async t => {
  let held; const listed = Promise.withResolvers();
  const f = await session(t, { answer: ({ method, params }, reply) => method === 'skills/list' && params.forceReload !== undefined && (held = reply, listed.resolve(), true) });
  const sent = f.runtime.send({ clientMessageId: 'one', text: '/some-skill go' });
  await listed.promise; await f.runtime.interrupt(); held({ result: { data: [] } });
  assert.match((await sent).reason, /^你停止了 Codex/);
  const g = await session(t, { answer: ({ method, params }) => method === 'skills/list' && params.forceReload !== undefined && (queueMicrotask(() => g.child.stdout.end()), true) });
  const lost = await g.runtime.send({ clientMessageId: 'two', text: '/some-skill go' });
  assert.ok(lost.status !== 'rejected' || /^Codex .*连接.*请/.test(lost.reason), JSON.stringify(lost));
});

test('a model change during a send holds the message and sends it with the new model', async t => {
  let refuse; const asked = Promise.withResolvers();
  const f = await session(t, { fast: true, model: 'model-a', effort: 'medium',
    answer: ({ method }, reply) => method === 'turn/start' && !refuse && (refuse = () => reply({ error: { code: -32602, message: 'unknown service_tier fast' } }), asked.resolve(), true) });
  const sent = f.runtime.send({ clientMessageId: 'one', text: 'hello' });
  await asked.promise;
  const changed = f.runtime.applyRouting({ model: 'model-b', effort: 'medium', fast: false });
  refuse(); await changed;
  assert.equal((await sent).status, 'delivered');
  assert.deepEqual(f.turns.map(turn => [turn.clientUserMessageId, turn.model]), [['one', 'model-b']]);
});

// The first message's turn has ended for Codex when the second is steered into it. look(n) answers the n-th status read: a status, null for
// no answer; turn(n) is the newest turn Codex lists then.
async function late(t, look, { error = { code: -32600, message: 'no active turn to steer' }, turn = () => ({ id: 'turn-1', status: 'completed' }), ...spec } = {}) {
  let reads = 0, steers = 0;
  const f = await session(t, { rpcTimeoutMs: 250, ...spec, answer({ method }, reply) {
    if (method === 'turn/steer') { ++steers; reply({ error }); }
    else if (method === 'thread/read') Promise.resolve(look(++reads, f)).then(type => type && reply({ result: { thread: { id: 'thread', status: { type } } } }));
    else if (method === 'thread/turns/list') reply({ result: { data: [turn(reads)] } });
    else return false;
    return true;
  } });
  await f.runtime.send({ clientMessageId: 'one', text: 'hello' });
  const sent = await f.runtime.send({ clientMessageId: 'two', text: 'more' });
  assert.equal(steers, 1); assert.notEqual(f.runtime.snapshot().state, 'disconnected');
  return { sent, reads, receipt: f.receipt(), started: f.turns.map(turn => turn.clientUserMessageId) };
}

test('a message steered into a turn that just ended starts its own once Codex’s answers agree, or a repeated read is answered', async t => {
  const busy = { id: 'turn-1', status: 'inProgress' }, done = { id: 'turn-1', status: 'completed' };
  for (const [look, options] of [[n => n === 1 ? 'active' : 'idle'], [n => n === 1 ? 'active' : 'idle', { error: { code: -32602, message: 'turn ended' } }],
    [() => 'idle', { turn: n => n < 3 ? busy : done }], [n => n === 1 ? null : 'idle'], [n => n === 1 ? 'active' : 'idle', { owner: 'dispatch' }]]) {
    const f = await late(t, look, options);
    assert.deepEqual([f.sent.status, f.started], ['delivered', ['one', 'two']]);
  }
});

test('without that proof the refusal stands: the message comes back with its reason, and nothing is in doubt', async t => {
  for (const [look, options] of [[() => 'active'], [() => null], [() => 'idle', { turn: () => ({ id: 'other', status: 'completed' }) }]]) {
    const f = await late(t, look, options);
    assert.deepEqual([f.reads, f.sent.status, f.started], [3, 'rejected', ['one']]);
    assert.match(f.sent.reason, /^Codex .*请.+。$/); assert.equal(f.receipt.reason, f.sent.reason);
  }
  assert.equal((await late(t, () => null, { owner: 'dispatch' })).sent.reason, 'worker_ended');
});

test('a stop or a change of settings while the end of the turn is read starts nothing', async t => {
  let mode = 'native';
  for (const change of [f => f.runtime.interrupt(), f => void f.runtime.applyRouting({ model: 'model-b' }).catch(() => {}),
    f => f.runtime.runOptions({ permissions: 'config' }), () => { mode = 'conductor'; }]) {
    const f = await late(t, async (n, f) => { await change(f); return 'idle'; }, { sessionMode: () => mode });
    assert.deepEqual([f.reads, f.sent.status, f.started], [1, 'rejected', ['one']], String(change));
  }
});

test('the turn’s end names the limit with the reset time of the used-up window', async t => {
  const f = await session(t), ended = new Promise(resolve => { const timer = setInterval(() => {
    const end = f.events.find(event => event.type === 'turn.completed'); if (end) { clearInterval(timer); resolve(end.payload); } }, 5); });
  await f.runtime.send({ clientMessageId: 'one', text: 'hello' });
  f.notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: NOW / 1000 + 2160 } } });
  f.notify('turn/completed', { turn: { id: 'turn-1', status: 'failed', items: [], error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } }, message: 'x' } } });
  assert.match((await ended).message, /受到限流，约 20:36 恢复/);
});
