const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { createClaudeSession, createSecretCleaner } = require('../electron/features/claude-sdk/session.cjs');
const { createNormalizer } = require('../electron/features/claude-sdk/normalize.cjs');
const { createRequests } = require('../electron/features/claude-sdk/requests.cjs');
const { runShell, remoteShell } = require('../electron/features/claude-sdk/shell.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(value).reverse(),
  decryptString: value => Buffer.from(value).reverse().toString(),
};

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-key-mask-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTimers() {
  const due = new Set();
  return {
    setTimeout(run) { const task = { run }; due.add(task); return task; },
    clearTimeout(task) { due.delete(task); },
    runAll() { for (const task of [...due]) { due.delete(task); task.run(); } },
  };
}

function assertHidden(texts, secret, maxLen = 4) {
  const needles = [];
  for (let i = 0; i <= secret.length - (maxLen + 1); i++) needles.push(secret.slice(i, i + maxLen + 1));
  for (const text of texts) {
    const visible = String(text ?? '').replaceAll('<secret>', '');
    assert.equal(visible.includes(secret), false, 'raw secret leaked');
    for (const needle of needles) assert.equal(visible.includes(needle), false, 'secret fragment leaked');
  }
}

async function runRemoteChunks(cleaner, chunks, exitCode = 0) {
  let pid;
  const deltas = [];
  const connection = {
    events: new EventEmitter(),
    request: async (name, params) => { if (name === 'shell-open') pid = params.processId; },
  };
  const abort = new AbortController();
  const running = remoteShell(connection)({
    command: 'cat',
    signal: abort.signal,
    clean: cleaner,
    output: chunk => deltas.push(chunk.delta),
  });
  await Promise.resolve();
  for (const [stream, text] of chunks) {
    connection.events.emit('shell-process', { processId: pid, stream, data: Buffer.from(text).toString('base64') });
  }
  if (exitCode === null) abort.abort();
  else connection.events.emit('shell-process', { processId: pid, type: 'shell-exit', code: exitCode });
  const result = await running;
  return { deltas, streamed: deltas.join(''), result };
}

function createEventWaiter() {
  const events = [], bus = new EventEmitter();
  const emit = event => { events.push(event); bus.emit('event', event); };
  const wait = predicate => {
    const hit = events.find(predicate);
    if (hit) return Promise.resolve(hit);
    return new Promise(resolve => {
      const onEvent = event => { if (predicate(event)) { bus.off('event', onEvent); resolve(event); } };
      bus.on('event', onEvent);
    });
  };
  return { events, emit, wait };
}

test('per-stream masking hides split secrets on stdout and stderr while preserving each stream order', async () => {
  const shortCleaner = createSecretCleaner(new Set(['ABCDEF']));
  const ordered = await runRemoteChunks(shortCleaner, [['stdout', 'AB'], ['stderr', 'CD'], ['stdout', 'ZZ'], ['stderr', 'ef']]);
  assert.equal(ordered.result.stdout, 'ABZZ');
  assert.equal(ordered.result.stderr, 'CDef');
  assert.equal(ordered.streamed, ordered.result.combined);

  const secret = 'sk-ant-fake-split-0123456789';
  const cleaner = createSecretCleaner(new Set([secret]));
  const outSplit = await runRemoteChunks(cleaner, [
    ['stdout', 'pre=' + secret.slice(0, 11)], ['stderr', 'warn\n'], ['stdout', secret.slice(11) + '=post'],
  ]);
  assert.equal(outSplit.result.stdout, 'pre=<secret>=post');
  assert.equal(outSplit.result.stderr, 'warn\n');
  assert.equal(outSplit.streamed, outSplit.result.combined);
  assertHidden([...outSplit.deltas, outSplit.result.stdout, outSplit.result.combined], secret);

  const errSplit = await runRemoteChunks(cleaner, [
    ['stderr', 'e=' + secret.slice(0, 7)], ['stdout', 'ok\n'], ['stderr', secret.slice(7, 16)], ['stderr', secret.slice(16) + '!'],
  ]);
  assert.equal(errSplit.result.stdout, 'ok\n');
  assert.equal(errSplit.result.stderr, 'e=<secret>!');
  assert.equal(errSplit.streamed, errSplit.result.combined);
  assertHidden([...errSplit.deltas, errSplit.result.stderr, errSplit.result.combined], secret);

  const interleaved = await runRemoteChunks(cleaner, [
    ['stderr', secret.slice(10, 15)], ['stdout', 'NOISE'], ['stderr', secret.slice(15)], ['stdout', secret.slice(0, 10)],
  ]);
  assert.equal(interleaved.result.stdout, 'NOISE' + secret.slice(0, 10));
  assert.equal(interleaved.result.stderr, secret.slice(10));
  assert.equal(interleaved.streamed, interleaved.result.combined);

  const aborted = await runRemoteChunks(cleaner, [['stdout', 'hi ' + secret.slice(0, 6)]], null);
  assert.equal(aborted.result.stdout, 'hi <secret>');
  assertHidden([...aborted.deltas, aborted.result.combined], secret);

  const straddle = await runRemoteChunks(cleaner, [
    ['stdout', 'a'.repeat(29980) + secret.slice(0, 12)], ['stdout', secret.slice(12) + 'z'.repeat(30)],
  ]);
  assert.equal(straddle.result.combined, 'a'.repeat(29980) + '<secret>zzzz\n[输出已截断]');
  assert.equal(straddle.streamed, straddle.result.combined);
});

test('real local runShell masks split secrets per stream and preserves stdout and stderr order', { timeout: 15000 }, async t => {
  const dir = tempDir(t), secret = 'sk-ant-fake-realpipe-0123456789';
  const cleaner = createSecretCleaner(new Set([secret]));
  const deltas = [];
  const res = await runShell({
    cwd: dir,
    env: process.env,
    command: `printf 'out=%s' '${secret.slice(0, 13)}'; printf 'err=%s' '${secret.slice(0, 10)}' >&2; printf '%s!' '${secret.slice(13)}'; printf '%s?' '${secret.slice(10)}' >&2`,
    signal: new AbortController().signal,
    clean: cleaner,
    output: chunk => deltas.push(chunk.delta),
  });
  await res.closed;
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, 'out=<secret>!');
  assert.equal(res.stderr, 'err=<secret>?');
  assert.equal(deltas.join(''), res.combined);
  assertHidden([...deltas, res.stdout, res.stderr, res.combined], secret);
});

test('cleaner handles quotes, backslashes, double-JSON-escaping and preserves valid JSON structure', () => {
  const quoteLead = '"sk-fake-lead-quote\\end\\';
  const cleaner = createSecretCleaner(new Set([quoteLead]));
  assert.equal(cleaner(`k=${quoteLead}x`), 'k=<secret>x');
  assert.equal(cleaner(JSON.stringify({ k: quoteLead })), '{"k":"<secret>"}');
  assert.deepEqual(cleaner.value({ [quoteLead]: [`a${quoteLead}b`] }), { '<secret>': ['a<secret>b'] });

  const bsSecret = 'sk-fake-"quote\\slash\\';
  const bsCleaner = createSecretCleaner(new Set([bsSecret]));
  const doubleEscaped = JSON.stringify(JSON.stringify({ k: bsSecret }));
  assert.equal(bsCleaner(doubleEscaped).includes('sk-fake-'), false);
  assert.deepEqual(JSON.parse(JSON.parse(bsCleaner(doubleEscaped))), { k: '<secret>' });

  const shortQuote = createSecretCleaner(new Set(['a"']));
  const normEvents = [], reqEvents = [];
  const norm = createNormalizer((type, payload) => normEvents.push({ type, payload }), shortQuote);
  norm({ type: 'assistant', uuid: 'u1', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { a: 'hello' } }] } });
  const reqs = createRequests({ publish: (type, payload) => reqEvents.push({ type, payload }), state: () => {}, clean: shortQuote });
  void reqs.open('Read', { a: 'hello' });
  reqs.cancel();
  assert.deepEqual(JSON.parse(normEvents[0].payload.content.input), { a: 'hello' });
  assert.deepEqual(JSON.parse(reqEvents[0].payload.preview), { a: 'hello' });
  assert.deepEqual(JSON.parse(shortQuote.value(reqEvents[0].payload.preview)), { a: 'hello' });
});

test('masking overlapping <secret> is idempotent and never produces double <secret>', async t => {
  const overlap = createSecretCleaner(new Set(['secret']));
  const once = overlap('token=secret!');
  assert.equal(once, 'token=<secret>!');
  assert.equal(overlap(once), 'token=<secret>!');
  assert.equal(overlap('a <secret> and secret'), 'a <secret> and <secret>');

  const dir = tempDir(t), fake = fakeSdk(), timers = makeTimers(), events = [];
  let pid;
  const ready = Promise.withResolvers();
  const conn = {
    events: new EventEmitter(),
    request: async (name, params) => {
      if (name === 'claude-check') return { root: false, version: '2.1.318', release: true };
      if (name === 'shell-open') { pid = params.processId; ready.resolve(); }
    },
    close() {},
  };
  const session = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', kind: 'ssh', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs' }, e => events.push(e), {
    loadSdk: async () => fake.sdk,
    launchRemote: async () => ({ connection: conn, cwd: dir }),
    credentials: { read: () => 'secret' },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    timers,
  });
  t.after(() => session.close());
  await session.start();
  const running = session.shell('sh-dbl', 'echo');
  await ready.promise;
  conn.events.emit('shell-process', { processId: pid, stream: 'stdout', data: Buffer.from('my secret value').toString('base64') });
  timers.runAll();
  conn.events.emit('shell-process', { processId: pid, type: 'shell-exit', code: 0 });
  await running;
  const card = events.findLast(e => e.type === 'item.upsert' && e.itemId === 'shell:sh-dbl');
  const delta = events.filter(e => e.type === 'item.delta' && e.itemId === 'shell:sh-dbl').map(e => e.payload.text).join('');
  assert.equal(delta, 'my <secret> value');
  assert.equal(card.payload.content.output, 'my <secret> value');
});

test('clean.value handles circular refs, self-returning toJSON and __proto__ without leaking or crashing', () => {
  const key = 'sk-ant-fake-cleanval-77777777';
  const cleaner = createSecretCleaner(new Set([key]));

  const selfJson = { a: key, toJSON() { return selfJson; } };
  const cleanedSelf = cleaner.value(selfJson);
  assert.equal(cleanedSelf.a, '<secret>');

  const allocJson = { toJSON() { return { toJSON: allocJson.toJSON }; } };
  assert.doesNotThrow(() => cleaner.value(allocJson));

  const cyc = { a: key };
  cyc.self = cyc;
  const cycOut = cleaner.value(cyc);
  assert.equal(cycOut.a, '<secret>');
  assert.equal(cycOut.self, cycOut);
  assert.equal(cycOut.self.a, '<secret>');

  const protoIn = JSON.parse(`{"__proto__":{"x":"${key}"}}`);
  const protoOut = cleaner.value(protoIn);
  assert.equal(Object.hasOwn(protoOut, '__proto__'), true);
  assert.equal(protoOut['__proto__'].x, '<secret>');
  assert.equal(({}).x, undefined);
});

test('secrets containing quotes and backslashes are masked in events, tool inputs, approvals and /status without JSON errors', async t => {
  const secret = 'sk-fake-"quote\\slash\\';
  const cwd = tempDir(t), fake = fakeSdk({ auto: false }), { events, emit, wait } = createEventWaiter();
  const query = fake.sdk.query, opened = Promise.withResolvers();
  fake.sdk.query = input => {
    const created = query(input);
    opened.resolve();
    return { ...created, getContextUsage: async () => ({ model: `m-${secret}`, totalTokens: 10, maxTokens: 100 }) };
  };
  const spec = { cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', model: 'm', effort: 'high', env: {} };
  const session = createClaudeSession(spec, emit, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 'm1', text: `use ${secret}x` });
  await opened.promise;

  const { canUseTool } = fake.calls[0].options;
  const asked = canUseTool('Bash', { command: `echo ${secret}y` }, { toolUseID: 'tu-1' });
  const req = events.find(e => e.type === 'request.opened');
  assert.ok(req);
  assert.equal(req.payload.preview.includes('<secret>'), true);
  assertHidden([req.payload.preview], secret);
  session.answer(req.payload.requestId, { decision: 'deny' });
  await asked;

  const done = wait(e => e.type === 'turn.completed');
  fake.emit({
    type: 'assistant', uuid: 'a1', user_message_uuid: 'm1',
    message: { id: 'msg1', model: 'fake-model', content: [
      { type: 'text', text: `val=${secret}z` },
      { type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: `run ${secret}w` } },
    ] },
  });
  fake.emit({ type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-2', content: { raw: `out=${secret}q` } }] } });
  fake.emit({ type: 'result', uuid: 'r1', user_message_uuid: 'm1', subtype: 'success', terminal_reason: 'completed', total_cost_usd: 0 });
  await done;

  const status = await session.send({ clientMessageId: 's1', text: '/status' });
  assert.equal(status.local.context.model, 'm-<secret>');
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(JSON.stringify(secret).slice(1, -1)), false);
  const toolItem = events.findLast(e => e.type === 'item.upsert' && e.itemId === 'tu-2');
  assert.equal(toolItem.payload.content.input, '{"command":"run <secret>w"}');
  assert.equal(toolItem.payload.content.output, '{"raw":"out=<secret>q"}');
});

test('panel() masks long and backslash secrets before truncating or splitting paths', async t => {
  const dir = tempDir(t), longKey = 'sk-ant-fake-' + 'X'.repeat(210), bsKey = 'sk-fake-"quote\\slash\\tail';
  let curKey = longKey;
  const fake = fakeSdk({ auto: false }), origQuery = fake.sdk.query;
  fake.sdk.query = input => ({
    ...origQuery(input),
    getContextUsage: async () => ({
      model: `prefix-${curKey}`,
      totalTokens: 10,
      maxTokens: 100,
      memoryFiles: [{ path: `/tmp/${curKey}`, tokens: 5 }],
      categories: [{ id: `id-${curKey}`, name: `cat-${curKey}`, tokens: 5, kind: 'used' }],
    }),
  });
  const session = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', env: {} }, () => {}, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => curKey },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await session.start();

  const stLong = await session.send({ clientMessageId: 's1', text: '/status' });
  assert.equal(stLong.local.context.model, 'prefix-<secret>');
  assert.equal(stLong.local.context.categories[0].id, 'id-<secret>');
  assert.equal(stLong.local.context.categories[0].name, 'cat-<secret>');
  assert.equal(stLong.local.context.memory[0].name, '<secret>');

  curKey = bsKey;
  const stBs = await session.send({ clientMessageId: 's2', text: '/status' });
  assert.equal(stBs.local.context.memory[0].name, '<secret>');
  assertHidden([JSON.stringify(stBs.local)], bsKey);
});

test('normalize masks secrets before 60000-char conversation truncation in tool results and user messages', () => {
  const secret = 'sk-ant-fake-straddle-60000-0123456789';
  const cleaner = createSecretCleaner(new Set([secret]));
  const events = [];
  const norm = createNormalizer((type, payload) => events.push({ type, payload }), cleaner);
  const big = 'a'.repeat(59990) + secret + 'z'.repeat(100);
  norm({ type: 'user', uuid: 'u-tool', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-big', content: big }] } });
  norm({ type: 'user', uuid: 'u-msg', message: { content: big } });
  const toolOut = events.find(e => e.payload.kind === 'tool').payload.content.output;
  const userOut = events.find(e => e.payload.kind === 'user-message').payload.content.text;
  assert.equal(toolOut.includes('<secret>'), true);
  assert.equal(userOut.includes('<secret>'), true);
  assertHidden([toolOut, userOut], secret);
});

test('models(), commands(), and shell() mask secrets in returned fields and thrown error messages', async t => {
  const dir = tempDir(t), key = 'sk-ant-fake-api-leak-99999999';
  let failModels = false, failCmds = false;
  const fake = fakeSdk({ auto: false }), origQuery = fake.sdk.query;
  fake.sdk.query = input => ({
    ...origQuery(input),
    getContextUsage: async () => ({ model: `obs-${key}`, totalTokens: 1, maxTokens: 10 }),
    supportedModels: async () => {
      if (failModels) throw new Error(`models failed key=${key}`);
      return [{ value: 'plain', displayName: 'Plain', description: `d-${key}` }];
    },
    supportedCommands: async () => [{ name: `cmd-${key}`, description: 'a'.repeat(1015) + key }],
  });
  const session = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', env: {} }, () => {}, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => key },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    runCommand: async () => { throw new Error(`spawn failed env=${key}`); },
  });
  t.after(() => session.close());
  await session.start();
  await session.send({ clientMessageId: 's1', text: '/status' });

  const models = await session.models();
  assert.equal(models.some(m => m.value === 'obs-<secret>' && m.displayName === 'obs-<secret>'), true);
  assertHidden([JSON.stringify(models)], key);

  failModels = true;
  await assert.rejects(session.models(), err => err.message === 'models failed key=<secret>');

  const cmds = await session.commands([{ name: `fb-${key}`, description: `fb-desc-${key}`, view: 'reading' }]);
  assert.equal(cmds.some(c => c.name === '/cmd-<secret>'), true);
  assertHidden([JSON.stringify(cmds)], key);

  const badFallback = { map() { if (!failCmds) { failCmds = true; throw new Error(`cmd err ${key}`); } return []; } };
  await assert.rejects(session.commands(badFallback), err => err.message === 'cmd err <secret>');

  await assert.rejects(session.shell('sh-err', 'bad'), err => err.message === 'spawn failed env=<secret>');
});

test('syncSecret retries after transient credentials.read() failure and avoids per-chunk reads without version', async t => {
  const dir = tempDir(t), key = 'sk-ant-fake-retry-read-55555555', fake = fakeSdk();
  let shouldThrow = true;
  fake.sdk.getSessionMessages = async () => [{ type: 'user', uuid: 'u1', session_id: fake.sessionId, message: { content: `k=${key}` } }];
  const evs = [];
  const s1 = createClaudeSession({
    cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs1',
    providerSessionId: fake.sessionId, env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'c') },
  }, e => evs.push(e), {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => { if (shouldThrow) throw new Error('temp_decrypt_fail'); return key; } },
    secretVersion: () => 0,
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => s1.close());
  await s1.start();
  shouldThrow = false;
  await s1.replayHistory();
  assertHidden([JSON.stringify(evs)], key);

  let reads = 0;
  const s2 = createClaudeSession({ cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs2', env: {} }, () => {}, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => { reads++; return key; } },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    runCommand: async ({ output, clean }) => {
      for (let i = 0; i < 100; i++) output({ delta: clean(`line ${i}\n`) });
      return { exitCode: 0, stdout: 'done', stderr: '', combined: 'done', closed: Promise.resolve() };
    },
  });
  t.after(() => s2.close());
  await s2.start();
  const before = reads;
  await s2.shell('sh-reads', 'echo');
  assert.ok(reads - before < 10, `expected < 10 reads for 100 chunks, got ${reads - before}`);
});

test('a key replaced while a !command is running is masked immediately in the same command output and model delivery', async t => {
  const dir = tempDir(t), fake = fakeSdk(), timers = makeTimers();
  const keyA = 'sk-ant-fake-initial-key-11111111';
  const keyB = 'sk-ant-fake-rotated-key-22222222';
  const keyC = 'sk-ant-fake-rotated-key-33333333';
  let emitChunk, finishCommand, pid;
  const shellReady = Promise.withResolvers();
  const spec = { cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', model: 'm', effort: 'high', env: {} };
  const connection = {
    events: new EventEmitter(),
    request: async (name, params) => {
      if (name === 'claude-check') return { root: false, version: '2.1.318', release: true };
      if (name === 'shell-open') {
        pid = params.processId;
        emitChunk = (stream, text) => connection.events.emit('shell-process', { processId: pid, stream, data: Buffer.from(text).toString('base64') });
        shellReady.resolve();
      }
    },
    close() {},
  };
  const sshRuntime = createClaudeRuntime({
    directory: path.join(dir, 'data-ssh'),
    safeStorage,
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    launchRemote: async () => ({ connection, cwd: dir, spawn: () => { throw new Error('unused'); } }),
    timers,
  });
  t.after(() => sshRuntime.close());
  sshRuntime.credentials.save(keyA);

  const sshEvents = [];
  const sshSession = sshRuntime.create({ ...spec, kind: 'ssh', runtimeSessionId: 'rs-ssh' }, event => sshEvents.push(event));
  await sshSession.start();
  const running = sshSession.shell('sh-1', 'print-keys');
  await shellReady.promise;

  emitChunk('stdout', 'a=' + keyA + '\n');
  timers.runAll();
  sshRuntime.credentials.save(keyB);
  sshRuntime.credentials.save(keyC);
  sshRuntime.credentials.clear();

  emitChunk('stdout', 'b=' + keyB.slice(0, 12));
  emitChunk('stdout', keyB.slice(12) + '\n');
  emitChunk('stderr', 'c=' + keyC.slice(0, 10));
  emitChunk('stderr', keyC.slice(10) + '\n');
  timers.runAll();
  connection.events.emit('shell-process', { processId: pid, type: 'shell-exit', code: 1 });
  const res = await running;
  assert.equal(res.exitCode, 1);

  const deltas = sshEvents.filter(e => e.type === 'item.delta' && e.itemId === 'shell:sh-1').map(e => e.payload.text);
  const card = sshEvents.findLast(e => e.type === 'item.upsert' && e.itemId === 'shell:sh-1');
  assert.equal(deltas.join(''), 'a=<secret>\nb=<secret>\nc=<secret>\n');
  assert.equal(card.payload.content.output, 'a=<secret>\nb=<secret>\nc=<secret>\n');
  const sentModel = fake.inputs.at(-1).message.content.map(b => b.text).join('');
  for (const k of [keyA, keyB, keyC]) assertHidden([...deltas, card.payload.content.output, sentModel], k);

  let activeKey = keyA;
  const directEvents = [];
  const direct = createClaudeSession(spec, event => directEvents.push(event), {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => activeKey },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    timers,
    runCommand: ({ output, clean }) => new Promise(resolve => {
      finishCommand = () => {
        activeKey = keyB;
        output({ delta: clean(`mid=${keyB}`) });
        timers.runAll();
        resolve({ exitCode: 0, stdout: `mid=${keyB}`, stderr: '', combined: `mid=${keyB}`, closed: Promise.resolve() });
      };
    }),
  });
  t.after(() => direct.close());
  await direct.start();
  const localRun = direct.shell('sh-2', 'echo mid');
  finishCommand();
  await localRun;
  const directCard = directEvents.findLast(e => e.type === 'item.upsert' && e.itemId === 'shell:sh-2');
  assert.equal(directCard.payload.content.output, 'mid=<secret>');
  assertHidden([directCard.payload.content.output, fake.inputs.at(-1).message.content.map(b => b.text).join('')], keyB);
});

test('replayHistory masks a saved key before any query is opened', async t => {
  const dir = tempDir(t), fake = fakeSdk(), events = [];
  const secret = 'sk-ant-fake-replay-key-99999999';
  fake.sdk.getSessionMessages = async () => [
    { type: 'user', uuid: 'u1', session_id: fake.sessionId, message: { content: `prompt ${secret}` } },
    { type: 'assistant', uuid: 'a1', session_id: fake.sessionId, message: { id: 'm1', content: [{ type: 'text', text: `reply ${secret}` }] } },
  ];
  const spec = { cwd: dir, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs',
    providerSessionId: fake.sessionId, model: 'm', effort: 'high', env: { PATH: '', HOME: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude') } };
  const session = createClaudeSession(spec, event => events.push(event), {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
  });
  t.after(() => session.close());
  await session.start();
  await session.replayHistory();
  assert.equal(fake.calls.length, 0);
  const texts = events.filter(e => e.type === 'item.upsert').map(e => e.payload.content.text);
  assert.deepEqual(texts, ['prompt <secret>', 'reply <secret>']);
  assertHidden(texts, secret);
});

function maskedSession(t, secret, fake, overrides = {}) {
  const cwd = tempDir(t), { events, emit, wait } = createEventWaiter();
  const session = createClaudeSession({ cwd, owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'rs', env: {} }, emit, {
    loadSdk: async () => fake.sdk,
    resolveExecutable: async () => process.execPath,
    credentials: { read: () => secret },
    usage: { record: () => ({ snapshot: {}, deltaUsdMicros: 0 }) },
    ...overrides,
  });
  t.after(() => session.close());
  return { session, events, wait };
}

test('a failed compaction is masked before its text is cut to 2000 characters', async t => {
  const secret = 'sk-ant-fake-compact-0123456789', fake = fakeSdk({ auto: false });
  const { session, events, wait } = maskedSession(t, secret, fake);
  await session.start();
  const ready = wait(event => event.type === 'routing.updated' && event.payload.observed.model);
  await session.send({ clientMessageId: 'm1', text: 'hi' });
  await ready;
  fake.emit({ type: 'system', subtype: 'status', status: 'compacting' });
  fake.emit({ type: 'assistant', error: 'api_error', message: { model: '<synthetic>', content: [{ type: 'text', text: 'x'.repeat(1988) + secret + 'end' }] } });
  fake.emit({ type: 'result', uuid: 'r1', user_message_uuid: 'm1', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0 });
  const done = await wait(event => event.type === 'turn.completed');
  const told = events.find(event => event.type === 'error' && event.payload.code === 'context_compaction_failed');
  assert.equal(told.payload.message, 'x'.repeat(1988) + '<secret>end');
  assertHidden([told.payload.message, done.payload.message], secret);
});

test('a thrown error is masked in its message, stack, causes and fields, and one without a secret is the same object', async t => {
  const secret = 'sk-ant-fake-error-0123456789';
  let thrown, count = 0;
  const { session } = maskedSession(t, secret, fakeSdk(), { runCommand: async () => { throw thrown; } });
  await session.start();
  const caught = error => { thrown = error; return session.shell(`sh-${++count}`, 'bad').then(() => assert.fail('must reject'), failure => failure); };

  const root = new TypeError(`root ${secret}`), middle = new Error('middle', { cause: root });
  const top = Object.assign(new RangeError(`top ${secret}`, { cause: middle }), { code: 'E_TOP', exitCode: 7, why: { values: { detail: secret } } });
  root.cause = top;
  void top.stack;
  const failure = await caught(Object.freeze(top));
  assert.notEqual(failure, top);
  assert.ok(failure instanceof RangeError && failure.cause.cause instanceof TypeError);
  assert.deepEqual([failure.name, failure.message, failure.code, failure.exitCode], ['RangeError', 'top <secret>', 'E_TOP', 7]);
  assert.deepEqual(failure.why, { values: { detail: '<secret>' } });
  assert.match(failure.stack, /^RangeError: top <secret>\n\s+at /);
  assert.equal(failure.cause.cause.message, 'root <secret>');
  assert.equal(failure.cause.cause.cause, failure, 'the cycle leads back to the masked error');
  assertHidden([failure.stack, failure.cause.stack, failure.cause.cause.stack], secret);
  assert.equal(top.message, `top ${secret}`, 'the original is left as it was');

  const aborted = await caught(new DOMException(`aborted ${secret}`, 'AbortError'));
  assert.deepEqual([aborted.name, aborted.message, aborted.code], ['AbortError', 'aborted <secret>', 20]);
  const text = await caught(new Error('outer', { cause: `text ${secret}` }));
  assert.equal(text.cause, 'text <secret>');
  const harmless = new Error('plain', { cause: new Error('fine') });
  harmless.cause.cause = harmless;
  assert.equal(await caught(harmless), harmless);
});

test('a thrown error masks secrets inside URL, Map and Set values and keys without mutating originals', async t => {
  const secret = 'sk-ant-fake-col-0123456789', special = 'sk-fake-"quote\\slash\\';
  let activeKey = secret, thrown, count = 0;
  const { session } = maskedSession(t, secret, fakeSdk(), {
    credentials: { read: () => activeKey },
    runCommand: async () => { throw thrown; },
  });
  await session.start();
  const caught = error => { thrown = error; return session.shell(`sh-col-${++count}`, 'bad').then(() => assert.fail('must reject'), failure => failure); };

  const origUrl = new URL(`https://user:${secret}@example.com/a?k=${secret}`);
  const mUrl = await caught(new Error('req failed', { cause: origUrl }));
  assert.equal(mUrl.cause instanceof URL, true);
  assertHidden([String(mUrl.cause), mUrl.cause.password, mUrl.cause.searchParams.get('k')], secret);
  assert.equal(origUrl.password, secret);

  const hostUrl = new URL(`https://${secret}.example.com/a`);
  const mHost = await caught(new Error('host', { cause: hostUrl }));
  assert.equal(mHost.cause, 'https://<secret>.example.com/a');

  const origMap = new Map([['auth', secret], [secret, { nested: secret }]]);
  origMap.set('self', origMap);
  const mMap = await caught(new Error('map', { cause: origMap }));
  assert.equal(mMap.cause instanceof Map, true);
  assert.equal(mMap.cause.get('auth'), '<secret>');
  assert.equal(mMap.cause.has(secret), false);
  assert.deepEqual(mMap.cause.get('<secret>'), { nested: '<secret>' });
  assert.equal(mMap.cause.get('self'), mMap.cause);
  assert.equal(origMap.get('auth'), secret);

  const origSet = new Set([secret, 'ok']);
  origSet.add(origSet);
  const mSet = await caught(new Error('set', { cause: origSet }));
  assert.equal(mSet.cause instanceof Set, true);
  assert.equal(mSet.cause.has(secret), false);
  assert.equal(mSet.cause.has('<secret>'), true);
  assert.equal(mSet.cause.has('ok'), true);
  assert.equal(mSet.cause.has(mSet.cause), true);
  assert.equal(origSet.has(secret), true);

  activeKey = special;
  const encodedUrl = new URL('https://example.com/p');
  encodedUrl.password = special;
  encodedUrl.searchParams.set('token', special);
  const mEncoded = await caught(new Error('enc', { cause: encodedUrl }));
  assert.equal(mEncoded.cause instanceof URL, true);
  assert.equal(mEncoded.cause.searchParams.get('token'), '<secret>');
  assertHidden([String(mEncoded.cause), decodeURIComponent(mEncoded.cause.password)], special);

  const cleanCols = new Error('clean', { cause: { u: new URL('https://example.com/safe'), m: new Map([['a', 'b']]), s: new Set(['c']) } });
  assert.equal(await caught(cleanCols), cleanCols);
});
