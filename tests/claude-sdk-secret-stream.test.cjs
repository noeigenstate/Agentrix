const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createClaudeSession, createSecretCleaner } = require('../electron/features/claude-sdk/session.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { remoteShell } = require('../electron/features/claude-sdk/shell.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-secret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTimers() {
  const due = new Set();
  return {
    due,
    setTimeout(run) { const task = { run }; due.add(task); return task; },
    clearTimeout(task) { due.delete(task); },
    runAll() { for (const task of [...due]) { due.delete(task); task.run(); } },
  };
}

function assertNoLongFragment(texts, secret, maxLen = 4) {
  const needles = [];
  for (let i = 0; i <= secret.length - (maxLen + 1); i++) needles.push(secret.slice(i, i + maxLen + 1));
  for (const text of texts) {
    const visible = text.replaceAll('<secret>', '');
    for (const needle of needles) {
      assert.equal(visible.includes(needle), false, `leaked fragment ${JSON.stringify(needle)} in ${JSON.stringify(text)}`);
    }
  }
}

function allSplits(text) {
  const cases = [];
  for (let i = 1; i < text.length; i++) cases.push([text.slice(0, i), text.slice(i)]);
  for (let i = 1; i < text.length - 1; i++) {
    for (let j = i + 1; j < text.length; j++) cases.push([text.slice(0, i), text.slice(i, j), text.slice(j)]);
  }
  cases.push([...text]);
  return cases;
}

function createFixture(t, secret, deps = {}) {
  const cwd = tempDir(t), fake = fakeSdk({ auto: false }), events = [], captured = [], bus = new EventEmitter();
  const spec = { cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', model: 'm', effort: 'high', env: {} };
  const wait = predicate => {
    const hit = events.find(predicate);
    if (hit) return Promise.resolve(hit);
    return new Promise(resolve => {
      const onEvent = event => { if (predicate(event)) { bus.off('event', onEvent); resolve(event); } };
      bus.on('event', onEvent);
    });
  };
  const emit = event => { events.push(event); bus.emit('event', event); };
  emit.captureReply = (turnId, itemId, update) => captured.push({ turnId, itemId, ...update });
  const session = createClaudeSession(spec, emit, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    ...deps,
  });
  t.after(() => session.close());
  const ready = wait(e => e.type === 'routing.updated' && e.payload.observed.model);
  return { fake, session, events, captured, wait, ready };
}

test('split fake secret never leaks >4-char fragments across UI or team-record captureReply', async t => {
  const secret = 'sk-fake-alpha9-beta7', body = `pre=${secret}=post`, expected = 'pre=<secret>=post';
  const splits = allSplits(body), f = createFixture(t, secret);
  await f.session.start();
  await f.session.send({ clientMessageId: 'turn-1', text: 'echo' });
  await f.ready;
  for (let idx = 0; idx < splits.length; idx++) {
    const id = `msg-${idx}`, chunks = splits[idx], startEv = f.events.length, startCap = f.captured.length;
    const done = f.wait(e => e.type === 'item.upsert' && e.itemId === `${id}:0`);
    f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id } } });
    const initial = idx === 0 ? chunks[0] : '', rest = idx === 0 ? chunks.slice(1) : chunks;
    f.fake.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: initial } } });
    for (const part of rest) f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } } });
    f.fake.emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
    f.fake.emit({ type: 'assistant', uuid: `a-${idx}`, user_message_uuid: 'turn-1', message: { id, model: 'fake-model', content: [{ type: 'text', text: body }] } });
    await done;
    const deltas = f.events.slice(startEv).filter(e => e.type === 'item.delta' && e.itemId === `${id}:0`).map(e => e.payload.text);
    const upserts = f.events.slice(startEv).filter(e => e.type === 'item.upsert' && e.itemId?.startsWith(`${id}:`));
    const caps = f.captured.slice(startCap).filter(c => c.itemId === `${id}:0`);
    assert.equal(deltas.join(''), expected);
    assert.deepEqual(upserts.map(u => [u.itemId, u.payload.content.text]), [[`${id}:0`, expected]]);
    assert.equal(caps.filter(c => !c.final).map(c => c.text).join(''), expected);
    assert.deepEqual(caps.filter(c => c.final).map(c => c.text), [expected]);
    assertNoLongFragment([...deltas, ...upserts.map(u => u.payload.content.text), ...caps.map(c => c.text)], secret);
  }
  const startEv = f.events.length, startCap = f.captured.length, pad = 'x'.repeat(65540);
  const completed = f.wait(e => e.type === 'turn.completed');
  f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-long' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: pad + secret.slice(0, 10) } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: secret.slice(10) + '!' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  f.fake.emit({ type: 'assistant', uuid: 'a-long', user_message_uuid: 'turn-1', message: { id: 'm-long', model: 'fake-model', content: [{ type: 'text', text: pad + secret + '!' }] } });
  f.fake.emit({ type: 'result', uuid: 'r-1', user_message_uuid: 'turn-1', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0.01 });
  await completed;
  const longStream = f.captured.slice(startCap).filter(c => c.itemId === 'm-long:0' && !c.final).map(c => c.text);
  assert.equal(longStream.join(''), pad + '<secret>!');
  assertNoLongFragment(longStream, secret);
  assert.deepEqual(f.events.slice(startEv).filter(e => e.type === 'item.upsert' && e.itemId?.startsWith('m-long:')).map(e => [e.itemId, e.payload.content.text.length]), [['m-long:0', 65536]]);
});

test('!command output redacts split fake secrets across 50ms flushes and matches final output', async t => {
  const secret = 'sk-fake-alpha9-beta7', body = `pre=${secret}=post`, expected = 'pre=<secret>=post';
  const splits = allSplits(body), timers = makeTimers();
  let emitChunk, finishCommand;
  const f = createFixture(t, secret, {
    timers,
    runCommand: ({ output }) => new Promise(resolve => {
      emitChunk = output;
      finishCommand = result => resolve({ ...result, closed: Promise.resolve() });
    }),
  });
  await f.session.start();
  await f.session.send({ clientMessageId: 'init-shell', text: 'hi' });
  await f.ready;
  const initIdle = f.wait(e => e.type === 'session.state' && e.payload.state === 'idle' && f.events.some(x => x.type === 'turn.completed'));
  f.fake.emit({ type: 'result', uuid: 'r-init', user_message_uuid: 'init-shell', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await initIdle;
  for (let idx = 0; idx < splits.length; idx++) {
    const id = `sh-${idx}`, chunks = splits[idx], startEv = f.events.length;
    const delivered = f.wait(e => e.type === 'input.receipt' && e.payload.clientMessageId === id && e.payload.status === 'delivered');
    const running = f.session.shell(id, 'echo test');
    let combined = '';
    for (const part of chunks) {
      combined += part;
      emitChunk({ delta: part, stdout: combined, stderr: '', combined });
      timers.runAll();
    }
    finishCommand({ exitCode: 0, stdout: combined, stderr: '', combined });
    await delivered;
    const turnDone = f.wait(e => e.type === 'turn.completed' && f.events.indexOf(e) >= startEv);
    f.fake.emit({ type: 'assistant', uuid: `sa-${idx}`, user_message_uuid: id, message: { id: `sm-${idx}`, model: 'fake-model', content: [{ type: 'text', text: 'ok' }] } });
    f.fake.emit({ type: 'result', uuid: `sr-${idx}`, user_message_uuid: id, subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
    await running;
    await turnDone;
    const deltas = f.events.slice(startEv).filter(e => e.type === 'item.delta' && e.itemId === `shell:${id}`).map(e => e.payload.text);
    const done = f.events.slice(startEv).findLast(e => e.type === 'item.upsert' && e.itemId === `shell:${id}`);
    assert.equal(deltas.join(''), expected);
    assert.equal(done.payload.content.output, expected);
    assertNoLongFragment([...deltas, done.payload.content.output], secret);
  }
});

test('!command output hides the saved key before the first message, also while the plan is billed', async t => {
  const secret = 'sk-fake-early-key42', timers = makeTimers();
  const runCommand = async ({ output }) => {
    output({ delta: 'k=' + secret.slice(0, 9) }); timers.runAll();
    output({ delta: secret.slice(9) }); timers.runAll();
    return { exitCode: 1, stdout: 'k=' + secret, stderr: '', combined: 'k=' + secret, closed: Promise.resolve() };
  };
  const { session, events, wait } = createFixture(t, secret, { timers, runCommand, takesKey: () => false });
  await session.start();
  session.shell('first', 'cat key').catch(() => {});
  await wait(e => e.itemId === 'shell:first' && e.payload.status === 'failed');
  const own = events.filter(e => e.itemId === 'shell:first');
  const deltas = own.filter(e => e.type === 'item.delta').map(e => e.payload.text), done = own.findLast(e => e.type === 'item.upsert');
  assert.equal(deltas.join(''), 'k=<secret>');
  assert.equal(done.payload.content.output, 'k=<secret>');
  assertNoLongFragment(deltas, secret);
});

test('a saved key that cannot be read neither stops a !command nor leaves the session busy', async t => {
  const read = () => { throw new Error('API 密钥无法解密，请重新保存。'); };
  const runCommand = async () => ({ exitCode: null, stdout: 'out', stderr: '', combined: 'out', closed: Promise.resolve() });
  const { session, events } = createFixture(t, null, { credentials: { read }, runCommand, takesKey: () => false });
  await session.start();
  for (const id of ['first', 'second']) {
    await session.shell(id, 'echo out');
    assert.equal(events.findLast(e => e.itemId === `shell:${id}`).payload.content.output, 'out');
    assert.equal(events.findLast(e => e.type === 'session.state').payload.state, 'idle');
  }
});

test('remoteShell with clean redacts split secrets across the (29992, 30000] boundary without leaking fragments', async () => {
  const secret = 'sk-fake-trunc-token-0123456789';
  const cleaner = createSecretCleaner(new Set([secret]));
  async function runCase(chunks) {
    let pid;
    const deltas = [];
    const connection = { events: new EventEmitter(), request: async (name, params) => { if (name === 'shell-open') pid = params.processId; } };
    const running = remoteShell(connection)({ command: 'cat', signal: new AbortController().signal, clean: cleaner, output: chunk => deltas.push(chunk.delta) });
    await Promise.resolve();
    for (const part of chunks) {
      connection.events.emit('shell-process', { processId: pid, stream: 'stdout', data: Buffer.from(part).toString('base64') });
    }
    connection.events.emit('shell-process', { processId: pid, type: 'shell-exit', code: 0 });
    const result = await running;
    return { deltas, streamed: deltas.join(''), result };
  }
  const straddle = await runCase(['a'.repeat(29980) + secret.slice(0, 12), secret.slice(12) + 'z'.repeat(30)]);
  assert.equal(straddle.result.combined, 'a'.repeat(29980) + '<secret>zzzz\n[输出已截断]');
  assert.equal(straddle.streamed, straddle.result.combined);
  assertNoLongFragment([...straddle.deltas, straddle.result.combined], secret);

  const exact = await runCase(['a'.repeat(29990) + secret.slice(0, 10), secret.slice(10)]);
  assert.equal(exact.result.combined, 'a'.repeat(29990) + '<secret>');
  assert.equal(exact.streamed, exact.result.combined);
  assertNoLongFragment([...exact.deltas, exact.result.combined], secret);
});

async function runAbruptStreamCase(t, secret, kind, tail, expect) {
  const f = createFixture(t, secret);
  await f.session.start();
  await f.session.send({ clientMessageId: `c-${kind}-${tail.length}`, text: 'go' });
  await f.ready;
  const firstDelta = f.wait(e => e.type === 'item.delta' && e.itemId === 'm:0');
  f.fake.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  f.fake.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi ' + tail } } });
  await firstDelta;
  let terminalState = null;
  if (kind === 'result') {
    const done = f.wait(e => e.type === 'turn.completed');
    f.fake.emit({ type: 'result', uuid: 'r', user_message_uuid: `c-${kind}-${tail.length}`, subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
    await done;
  } else if (kind === 'eof') {
    const done = f.wait(e => e.type === 'session.state' && e.payload.state === 'disconnected');
    f.fake.end();
    await done;
    terminalState = 'disconnected';
  } else if (kind === 'error') {
    const done = f.wait(e => e.type === 'session.state' && e.payload.state === 'failed');
    f.fake.fail(new Error('stream_dropped'));
    await done;
    terminalState = 'failed';
  } else {
    const closing = f.session.close();
    if (kind === 'close-with-result') {
      f.fake.emit({ type: 'result', uuid: 'r-close', user_message_uuid: `c-${kind}-${tail.length}`, subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
    }
    await closing;
    terminalState = 'stopped';
  }
  const deltaEntries = f.events.map((e, i) => [i, e]).filter(([, e]) => e.type === 'item.delta' && e.itemId === 'm:0');
  if (terminalState) {
    const endIdx = f.events.findIndex(e => e.type === 'session.state' && e.payload.state === terminalState);
    assert.ok(endIdx >= 0 && deltaEntries.every(([i]) => i < endIdx), `${kind} flushes before ${terminalState}`);
    if (terminalState === 'stopped') {
      assert.deepEqual(f.events.slice(endIdx + 1).filter(e => e.type !== 'context.compacting'), [], `${kind} emits no item after stopped`);
    }
  }
  assert.equal(deltaEntries.map(([, e]) => e.payload.text).join(''), expect, `${kind} UI`);
  assert.equal(f.captured.filter(c => c.itemId === 'm:0').map(c => c.text).join(''), expect, `${kind} capture`);
  assertNoLongFragment(deltaEntries.map(([, e]) => e.payload.text), secret);
  const count = deltaEntries.length;
  await f.session.close();
  assert.equal(f.events.filter(e => e.type === 'item.delta' && e.itemId === 'm:0').length, count, `${kind} flushes once`);
}

test('abrupt model stream termination flushes <=4 pending chars as text and >4 as <secret>, once and before stopped', async t => {
  const secret = 'sk-fake-token-9999';
  const tails = [['sk-f', 'hi sk-f'], ['sk-fa', 'hi <secret>']];
  for (const kind of ['result', 'eof', 'error', 'close', 'close-with-result']) {
    for (const [tail, expect] of tails) await runAbruptStreamCase(t, secret, kind, tail, expect);
  }
});

test('abrupt !command termination flushes <=4 pending chars as text and >4 as <secret>, once and before stopped', async t => {
  const secret = 'sk-fake-token-9999';
  const tails = [['sk-f', 'hi sk-f'], ['sk-fa', 'hi <secret>']];
  for (const mode of ['close', 'interrupt', 'error']) {
    for (const [tail, expect] of tails) {
      const timers = makeTimers();
      let emitChunk, settleCmd;
      const f = createFixture(t, secret, {
        timers,
        shellStopTimeoutMs: 10,
        runCommand: ({ output, signal }) => new Promise((resolve, reject) => {
          emitChunk = output;
          settleCmd = { resolve, reject };
          if (mode === 'interrupt') {
            signal.addEventListener('abort', () => resolve({ exitCode: null, stdout: 'hi ' + tail, stderr: '', combined: 'hi ' + tail, closed: Promise.resolve() }), { once: true });
          }
        }),
      });
      await f.session.start();
      await f.session.send({ clientMessageId: 's0', text: 'hi' });
      await f.ready;
      const idle = f.wait(e => e.type === 'session.state' && e.payload.state === 'idle' && f.events.some(x => x.type === 'turn.completed'));
      f.fake.emit({ type: 'result', uuid: 'r0', user_message_uuid: 's0', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
      await idle;
      const running = f.session.shell('sh-pend', 'sleep 10');
      void running.catch(() => {});
      emitChunk({ delta: 'hi ' + tail, stdout: 'hi ' + tail, stderr: '', combined: 'hi ' + tail });
      timers.runAll();
      if (mode === 'close') {
        await f.session.close();
        const stopIdx = f.events.findIndex(e => e.type === 'session.state' && e.payload.state === 'stopped');
        const deltas = f.events.map((e, i) => [i, e]).filter(([, e]) => e.type === 'item.delta' && e.itemId === 'shell:sh-pend');
        assert.ok(deltas.every(([i]) => i < stopIdx), `shell close:${tail} before stopped`);
        assert.equal(deltas.map(([, e]) => e.payload.text).join(''), expect);
        settleCmd.resolve({ exitCode: null, stdout: 'hi ' + tail, stderr: '', combined: 'hi ' + tail, closed: Promise.resolve() });
        await running;
        assert.deepEqual(f.events.slice(stopIdx + 1).filter(e => e.type !== 'context.compacting'), []);
      } else {
        if (mode === 'interrupt') { await f.session.interrupt(); await running; }
        else { settleCmd.reject(new Error('boom')); await assert.rejects(running, /boom/); }
        const deltas = f.events.filter(e => e.type === 'item.delta' && e.itemId === 'shell:sh-pend').map(e => e.payload.text);
        const upsert = f.events.findLast(e => e.type === 'item.upsert' && e.itemId === 'shell:sh-pend');
        assert.equal(deltas.join(''), expect, `shell ${mode}:${tail} deltas`);
        assert.equal(upsert.payload.content.output, expect, `shell ${mode}:${tail} upsert`);
        assertNoLongFragment([...deltas, upsert.payload.content.output], secret);
      }
    }
  }
});

test('overlapping secrets always match longest first and streaming agrees with full redaction', () => {
  const cases = [
    { keys: ['sk-1234', 'sk-123456'], text: 'pre=sk-123456=post', expect: 'pre=<secret>=post' },
    { keys: ['sk-123456', 'sk-1234'], text: 'pre=sk-123456=post', expect: 'pre=<secret>=post' },
    { keys: ['123456', 'sk-1234'], text: 'pre=sk-123456=post', expect: 'pre=<secret>56=post' },
    { keys: ['sk-1234', '123456'], text: 'pre=sk-123456=post', expect: 'pre=<secret>56=post' },
    { keys: ['sk-1234', '12345678'], text: 'pre=sk-12345678=post', expect: 'pre=sk-<secret>=post' },
    { keys: ['12345678', 'sk-1234'], text: 'pre=sk-12345678=post', expect: 'pre=sk-<secret>=post' },
    { keys: ['xxsk', 'sk-1234', '12345678'], text: 'xxsk-12345678', expect: '<secret>-<secret>' },
    { keys: ['xxsk', 'sk-1234', '12345678'], text: 'xxsk-1234ZZ', expect: 'xx<secret>ZZ' },
  ];
  for (const { keys, text, expect } of cases) {
    const cleaner = createSecretCleaner(new Set(keys));
    assert.equal(cleaner(text), expect, `full ${JSON.stringify(keys)} on ${text}`);
    for (const chunks of allSplits(text)) {
      const events = [], caps = [];
      const normalize = createNormalizer((type, payload, extra) => events.push({ type, payload, ...extra }), cleaner, (id, update) => caps.push({ id, ...update }));
      normalize({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } });
      normalize({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      for (const part of chunks) {
        normalize({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: part } } });
      }
      normalize({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
      normalize({ type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'text', text }] } });
      const deltas = events.filter(e => e.type === 'item.delta').map(e => e.payload.text).join('');
      const upserts = events.filter(e => e.type === 'item.upsert');
      assert.equal(deltas, expect, `streamed ${JSON.stringify(keys)} ${JSON.stringify(chunks)}`);
      assert.deepEqual(upserts.map(u => [u.itemId, u.payload.content.text]), [['m1:0', expect]]);
      assert.equal(caps.filter(c => !c.final).map(c => c.text).join(''), expect);
      assert.deepEqual(caps.filter(c => c.final).map(c => c.text), [expect]);
    }
  }
});
