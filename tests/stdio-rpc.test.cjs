const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { createRpc, SILENCE_DEADLINE } = require('../electron/shared/stdio-rpc.cjs');

// A manual clock: timers run only on tick, in due order, and live() counts the timers still armed.
function manualClock() {
  let time = 0, next = 0;
  const due = new Map();
  const timers = {
    setTimeout(fn, ms) { due.set(++next, { fn, at: time + ms }); return next; },
    clearTimeout(id) { due.delete(id); },
  };
  function tick(ms) {
    const end = time + ms;
    for (;;) {
      const [id, timer] = [...due].filter(([, entry]) => entry.at <= end).sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!timer) break;
      due.delete(id); time = timer.at; timer.fn();
    }
    time = end;
  }
  return { timers, now: () => time, tick, live: () => due.size };
}

function watch(promise) {
  const state = { settled: false };
  promise.then(value => Object.assign(state, { settled: true, value }), error => Object.assign(state, { settled: true, error }));
  return state;
}
const flush = async () => { for (let step = 0; step < 10; step++) await null; };

function fixture(t, options) {
  const writes = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: new Writable({
      write(chunk, _encoding, done) { writes.push(JSON.parse(chunk.toString())); done(); },
    }),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const rpc = createRpc(child, options);
  t.after(() => {
    rpc.close();
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  });
  return { child, rpc, writes, receive: frame => child.stdout.write(JSON.stringify(frame) + '\n') };
}

test('writes a versionless request and notification by default', async t => {
  const { rpc, writes, receive } = fixture(t);
  const answer = rpc.request('initialize', { version: 1 });
  rpc.notify('initialized');
  assert.deepEqual(writes, [
    { id: '1', method: 'initialize', params: { version: 1 } },
    { method: 'initialized', params: {} },
  ]);
  receive({ id: 1, result: 'different request ID' });
  receive({ id: '1', result: 'ready' });
  assert.equal(await answer, 'ready');
});

test('JSON-RPC 2.0 tags each write and preserves the peer request ID in answers', async t => {
  const requests = [], notifications = [];
  const { rpc, writes, receive } = fixture(t, {
    jsonrpc: true,
    onRequest: request => requests.push(request),
    onNotification: (...args) => notifications.push(args),
  });
  const answer = rpc.request('initialize', {});
  rpc.notify('initialized', { ready: true });
  const incoming = { jsonrpc: '2.0', id: 'jetski-acp-front:2', method: 'peer/request', params: { title: 'Continue?' } };
  receive(incoming);
  receive({ jsonrpc: '2.0', method: 'peer/update', params: { state: 'ready' } });
  receive({ jsonrpc: '2.0', id: '1', result: { ready: true } });
  assert.deepEqual(requests, [incoming]);
  assert.deepEqual(notifications, [['peer/update', { state: 'ready' }]]);
  assert.deepEqual(await answer, { ready: true });
  rpc.respond(requests[0].id, { allowed: true });
  rpc.reject('jetski-acp-front:3');
  assert.deepEqual(writes, [
    { jsonrpc: '2.0', id: '1', method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'initialized', params: { ready: true } },
    { jsonrpc: '2.0', id: 'jetski-acp-front:2', result: { allowed: true } },
    { jsonrpc: '2.0', id: 'jetski-acp-front:3', error: { code: -32601, message: 'Unsupported request' } },
  ]);
});

test('process exit rejects written and queued requests with their delivery status', async t => {
  const disconnects = [], written = [];
  const { child, rpc, writes } = fixture(t, { onDisconnect: code => disconnects.push(code) });
  const write = child.stdin.write.bind(child.stdin);
  child.stdin.write = chunk => { write(chunk); return false; };
  const first = rpc.request('written', {}, undefined, { onWritten: () => written.push('written') });
  const second = rpc.request('queued', {}, undefined, { onWritten: () => written.push('queued') });
  child.emit('exit', 1);
  child.emit('close', 1);
  await Promise.all([
    assert.rejects(first, { code: 'process_exited', uncertain: true }),
    assert.rejects(second, { code: 'process_exited', uncertain: false }),
  ]);
  assert.deepEqual(writes, [{ id: '1', method: 'written', params: {} }]);
  assert.deepEqual(written, ['written']);
  assert.deepEqual(disconnects, ['process_exited']);
});

test('a silence deadline waits while the peer keeps sending and fails once, after the silence, without sending again', async t => {
  const clock = manualClock();
  const { child, rpc, writes } = fixture(t, { timers: clock.timers, now: clock.now });
  const peer = text => child.stdout.emit('data', Buffer.from(text));
  const loading = watch(rpc.request('thread/resume', {}, SILENCE_DEADLINE));
  for (let step = 0; step < 4; step++) {
    clock.tick(20000);
    peer(JSON.stringify({ method: 'session/update', params: { step } }) + '\n');
  }
  // Half of a large frame is the peer still sending too.
  clock.tick(20000); peer('{"method":"progress","params":{"text":"');
  clock.tick(29999); await flush();
  assert.equal(loading.settled, false, 'a peer that keeps sending is still working after 129 seconds');
  clock.tick(1); await flush();
  assert.equal(loading.error.code, 'rpc_timeout');
  assert.equal(loading.error.uncertain, true);
  assert.equal(loading.error.waitedMs, 130000, 'the error says how long it waited in all');
  clock.tick(600000); await flush();
  assert.equal(writes.filter(row => row.method === 'thread/resume').length, 1, 'never sent again');
  assert.equal(clock.live(), 0, 'no timer stays armed after the timeout');
});

test('a silence deadline ends at its limit, and a reply, a close or a fixed deadline leaves no timer behind', async t => {
  const clock = manualClock();
  const { child, rpc } = fixture(t, { timers: clock.timers, now: clock.now });
  const peer = text => child.stdout.emit('data', Buffer.from(text));
  const busy = watch(rpc.request('busy', {}, { silenceMs: 30000, limitMs: 60000 }));
  for (let step = 0; step < 3; step++) { clock.tick(20000); peer('{"method":"tick","params":{}}\n'); }
  await flush();
  assert.equal(busy.error.code, 'rpc_timeout');
  assert.equal(busy.error.waitedMs, 60000, 'the limit holds even while the peer keeps sending');
  assert.equal(clock.live(), 0);

  const answered = watch(rpc.request('answered', {}, SILENCE_DEADLINE));
  clock.tick(25000); peer('{"id":"2","res');
  clock.tick(25000); peer('ult":{"ok":true}}\n'); await flush();
  assert.deepEqual(answered.value, { ok: true }, 'a reply sent in parts arrives after more than one silence period');
  assert.equal(clock.live(), 0, 'the reply cleared both timers');

  const fixed = watch(rpc.request('fixed', {}, 100));
  clock.tick(99); peer('{"method":"tick","params":{}}\n'); clock.tick(1); await flush();
  assert.equal(fixed.error.code, 'rpc_timeout', 'a fixed deadline is not restarted by the peer');
  assert.equal(fixed.error.waitedMs, 100);

  const open = watch(rpc.request('open', {}, SILENCE_DEADLINE));
  rpc.close(); await flush();
  assert.equal(open.error.code, 'closed');
  assert.equal(clock.live(), 0, 'closing cleared every timer');
});

test('a deferred silence deadline rechecks without writing again and resumes with the full silence window', async t => {
  const clock = manualClock(), checks = [];
  const { rpc, writes } = fixture(t, clock);
  const request = watch(rpc.request('work', {}, { silenceMs: 10, limitMs: 30, deferMs: waitedMs => {
    checks.push(waitedMs);
    return waitedMs < 40 ? 15 : 0;
  } }));
  clock.tick(49); await flush();
  assert.deepEqual([request.settled, checks, clock.live()], [false, [10, 25, 40], 2]);
  clock.tick(1); await flush();
  assert.deepEqual([request.error.code, request.error.waitedMs, request.error.uncertain, writes.length, clock.live()], ['rpc_timeout', 50, true, 1, 0]);
});

test('a deferred limit releases its timer on reply or exit and cannot protect an unwritten request', async t => {
  const clock = manualClock(), { rpc, child, receive } = fixture(t, clock);
  const deadline = { silenceMs: 10, limitMs: 15, deferMs: () => 5 };
  const first = rpc.request('work', {}, deadline);
  clock.tick(9); receive({ method: 'progress' }); clock.tick(6);
  assert.equal(clock.live(), 1);
  receive({ id: '1', result: 'done' });
  assert.deepEqual([await first, clock.live()], ['done', 0]);

  child.stdin.write = () => false;
  const active = watch(rpc.request('active', {}, deadline)), queued = watch(rpc.request('queued', {}, deadline));
  clock.tick(10); await flush();
  assert.deepEqual([active.settled, queued.error.code, queued.error.uncertain], [false, 'rpc_timeout', false]);
  child.emit('exit', 1); await flush();
  assert.deepEqual([active.error.code, clock.live()], ['process_exited', 0]);
});

test('a silence deadline with limitMs: null survives active streaming past SILENCE_DEADLINE and times out only after silence', async t => {
  const clock = manualClock(), checks = [];
  const { child, rpc, receive } = fixture(t, clock);
  const streaming = watch(rpc.request('session/prompt', {}, { silenceMs: 30000, limitMs: null, deferMs: waitedMs => { checks.push(waitedMs); return waitedMs < 700000 ? 60000 : 0; } }));
  assert.equal(clock.live(), 1, 'limitMs: null arms only the silence watchdog');
  for (let step = 0; step < 20; step++) {
    clock.tick(25000);
    child.stdout.emit('data', Buffer.from('{"method":"session/update","params":{}}\n'));
  }
  await flush();
  assert.equal(streaming.settled, false, 'active streaming past 500s is not cut off');
  clock.tick(30000); await flush();
  assert.deepEqual([streaming.settled, checks], [false, [530000]], 'silence invokes deferMs');
  clock.tick(180000); await flush();
  assert.equal(streaming.settled, false);
  clock.tick(30000); await flush();
  assert.deepEqual([streaming.error.code, streaming.error.uncertain, streaming.error.waitedMs, clock.live()], ['rpc_timeout', true, 740000, 0]);

  const reply = rpc.request('session/prompt', {}, { silenceMs: 1000, limitMs: null });
  receive({ id: '2', result: 'ok' });
  assert.deepEqual([await reply, clock.live()], ['ok', 0]);
});
