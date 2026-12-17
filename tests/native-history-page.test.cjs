const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEventStream } = require('../electron/shared/native-events.cjs');
const { createRouter } = require('../electron/features/native-session/router.cjs');
const { registerIpc } = require('../electron/features/native-session/ipc.cjs');
const { createNativeHost } = require('../electron/features/native-session/host.cjs');
const { validEvent } = require('../electron/features/native-session/validate.cjs');
const { captureRoomSnapshot, SNAPSHOT_ENTRIES } = require('../electron/features/native-session/room-snapshot.cjs');
const { createClaudeRuntime } = require('../electron/features/claude-sdk/index.cjs');
const { fakeSdk } = require('./fixtures/claude-sdk.cjs');

const baseSpec = (extra = {}) => ({
  owner: 'gui', agent: 'codex', transport: 'codex-app-server', projectId: 'p', terminalId: 't',
  runtimeSessionId: 'rt-1', providerSessionId: 'prov-1', ...extra,
});

test('silent publish archives without emitting; no-arg snapshot stays full while tail snapshot trims and pages', () => {
  const emitted = [];
  const stream = createEventStream(baseSpec(), event => emitted.push(event), () => 1000);
  stream.publish('session.state', { state: 'starting', reason: null });
  for (let i = 1; i <= 140; i++) {
    const kind = i % 2 === 1 ? 'user-message' : 'agent-message';
    stream.publish('item.upsert', { kind, status: 'completed', content: { text: `msg-${i}` } }, { itemId: `i-${i}`, replay: true, silent: true });
  }
  stream.publish('routing.updated', {
    declared: { model: 'm', effort: null, fast: null }, effective: { model: 'm', effort: null, fast: null },
    observed: { model: 'm', effort: null, fast: null }, reason: null,
  });
  stream.publish('request.opened', { requestId: 'req-1', kind: 'command', blocking: true, title: 'Run', preview: 'ls', actions: ['allow', 'deny'], providerData: null });
  stream.publish('input.receipt', { clientMessageId: 'unsent-1', status: 'rejected' });
  stream.publish('item.upsert', { kind: 'user-message', status: 'interrupted', content: { text: 'retry me', clientMessageId: 'unsent-1', unsent: true } }, { itemId: 'unsent-1' });
  stream.publish('session.state', { state: 'idle', reason: null });

  assert.equal(emitted.some(event => event.replay), false);
  assert.equal(stream.snapshot().events.filter(event => event.type === 'item.upsert').length, 141);
  assert.equal(captureRoomSnapshot({ record: { inputs: new Map() }, spec: baseSpec() }, stream).entries.length, SNAPSHOT_ENTRIES);

  const tail = stream.snapshot({ tailVisible: 20, tailRaw: 80 });
  assert.equal(tail.hasEarlier, true);
  assert.match(tail.historyCursor, /^mem:\d+$/);
  assert.ok(tail.events.some(event => event.type === 'session.state' && event.payload.state === 'idle'));
  assert.ok(tail.events.some(event => event.type === 'routing.updated'));
  assert.ok(tail.events.some(event => event.type === 'request.opened' && event.payload.requestId === 'req-1'));
  assert.ok(tail.events.some(event => event.type === 'input.receipt' && event.payload.clientMessageId === 'unsent-1'));
  assert.ok(tail.events.some(event => event.itemId === 'unsent-1' && event.payload.content.unsent === true));
  const tailHistory = tail.events.filter(event => event.type === 'item.upsert' && event.itemId !== 'unsent-1');
  assert.equal(tailHistory.length, 20);
  assert.equal(tailHistory[0].itemId, 'i-121');
  assert.equal(tailHistory.at(-1).itemId, 'i-140');

  const collected = tailHistory.map(event => event.itemId);
  let cursor = tail.historyCursor;
  while (cursor) {
    const page = stream.historyPage({ cursor, limit: 30 });
    assert.ok(page.events.every(event => event.replay === true && validEvent(event)));
    collected.unshift(...page.events.map(event => event.itemId));
    cursor = page.historyCursor;
  }
  assert.equal(collected.length, 140);
  assert.equal(collected[0], 'i-1');
  assert.equal(collected.at(-1), 'i-140');
});

test('tail snapshot keeps the entire latest turn intact even when tool calls exceed tailRaw', () => {
  const stream = createEventStream(baseSpec(), () => {}, () => 1000);
  stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'old q' } }, { itemId: 'old-u', replay: true, silent: true });
  stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'old a' } }, { itemId: 'old-a', replay: true, silent: true });
  stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'latest q' } }, { itemId: 'last-u', replay: true, silent: true });
  for (let i = 1; i <= 95; i++) {
    stream.publish('item.upsert', { kind: 'tool', status: 'completed', content: { tool: `t-${i}` } }, { itemId: `tool-${i}`, replay: true, silent: true });
  }
  stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'latest a' } }, { itemId: 'last-a', replay: true, silent: true });

  const tail = stream.snapshot({ tailVisible: 20, tailRaw: 80 });
  const ids = tail.events.filter(event => event.type === 'item.upsert').map(event => event.itemId);
  assert.equal(ids.length, 97);
  assert.equal(ids[0], 'last-u');
  assert.equal(ids.at(-1), 'last-a');
  assert.equal(tail.hasEarlier, true);
  const older = stream.historyPage({ cursor: tail.historyCursor, limit: 20 });
  assert.deepEqual(older.events.map(event => event.itemId), ['old-u', 'old-a']);
  assert.equal(older.hasEarlier, false);
  assert.equal(older.historyCursor, null);
});

test('router transitions from memory cursor to opaque external cursor, validates IPC and rejects stale or forged cursors', async t => {
  const emitted = [], providerLoads = [];
  const ci = '[Agentrix] CI watch 2a8b84f completed: passed 1, failed 0, skipped 0. Check it with sync_ci and report to the owner.';
  const externalPages = new Map([
    ['raw-page-1', {
      events: [
        { type: 'item.upsert', itemId: 'ext-1', turnId: 't-ext', payload: { kind: 'user-message', status: 'completed', content: { text: ci } } },
        { type: 'item.upsert', itemId: 'ext-2', turnId: 't-ext', payload: { kind: 'tool', status: 'in-progress', content: { tool: 'bash' } } },
        { type: 'item.upsert', itemId: 'ext-3', turnId: 't-ext', payload: { kind: 'agent-message', status: 'completed', content: { text: 'older reply' } } },
      ],
      nextCursor: 'raw-page-2',
    }],
    ['raw-page-2', {
      events: [{ type: 'item.upsert', itemId: 'ext-0', turnId: 't-0', payload: { kind: 'user-message', status: 'completed', content: { text: 'first question' } } }],
      nextCursor: null,
    }],
  ]);
  let holdLoad = null;
  const codex = { create(spec, emit) {
    assert.equal(spec.initialReplayLimit, 40, 'router injects initialReplayLimit for GUI Codex resume');
    const stream = createEventStream({ ...spec, transport: 'codex-app-server' }, emit, () => 200);
    let state = 'stopped';
    return {
      async resume() {
        stream.provider('thread-1');
        for (let i = 1; i <= 30; i++) {
          stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: `mem-${i}` } }, { itemId: `mem-${i}`, replay: true });
        }
        state = 'idle';
        stream.publish('session.state', { state, reason: null });
        return { providerSessionId: 'thread-1' };
      },
      historyCursor: () => 'raw-page-1',
      async loadOlderHistory({ cursor, limit }) {
        providerLoads.push({ cursor, limit });
        if (holdLoad) await holdLoad.promise;
        return externalPages.get(cursor);
      },
      snapshot: () => ({ ...stream.snapshot(), state }),
      async close() { state = 'stopped'; },
    };
  } };
  const router = createRouter({ codex, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) },
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', projectId: 'p', terminalId, cwd: '/fake', agent, providerSessionId: 'thread-1' }),
    emit: event => emitted.push(event) });
  t.after(() => router.close());

  const handles = new Map();
  registerIpc({ handle: (name, fn) => handles.set(name, fn), router, settings: { get: () => ({}) }, claude: { credentials: { status: () => ({ saved: false }) } } });
  const { runtimeSessionId } = await router.start('t', { agent: 'codex', resume: true });
  assert.equal(emitted.some(event => event.replay), false);

  const snap = handles.get('native:snapshot')('t');
  assert.equal(snap.hasEarlier, true);
  assert.match(snap.historyCursor, /^mem:\d+$/);
  const memPage = await handles.get('native:history-page')('t', runtimeSessionId, { cursor: snap.historyCursor, limit: 20 });
  assert.equal(memPage.events.length, 10);
  assert.equal(memPage.hasEarlier, true);
  assert.match(memPage.historyCursor, /^ext:/, 'memory exhaustion hands off to an opaque external cursor');
  assert.notEqual(memPage.historyCursor, 'raw-page-1');

  // Validation and forged cursor checks.
  for (const bad of [{}, { cursor: '' }, { cursor: 'mem:1', limit: 0 }, { cursor: 'mem:1', limit: 101 }, { cursor: 'mem:1', limit: 1.5 }, { cursor: 'mem:1', extra: 1 }]) {
    assert.throws(() => handles.get('native:history-page')('t', runtimeSessionId, bad));
  }
  await assert.rejects(handles.get('native:history-page')('t', runtimeSessionId, { cursor: 'ext:forged-cursor' }), /无效的历史游标/);
  await assert.rejects(handles.get('native:history-page')('t', 'wrong-session', { cursor: memPage.historyCursor }), /会话已变化/);

  const extPage1 = await handles.get('native:history-page')('t', runtimeSessionId, { cursor: memPage.historyCursor, limit: 20 });
  assert.deepEqual(providerLoads, [{ cursor: 'raw-page-1', limit: 20 }]);
  assert.equal(extPage1.events.every(event => event.replay === true && validEvent(event)), true);
  assert.equal(extPage1.events[0].payload.content.internal, true, 'internal wake-ups are marked on older pages');
  assert.equal(extPage1.events[1].payload.status, 'unknown', 'unfinished historical tools settle to unknown');
  assert.equal(extPage1.hasEarlier, true);
  assert.match(extPage1.historyCursor, /^ext:/);

  const extPage2 = await handles.get('native:history-page')('t', runtimeSessionId, { cursor: extPage1.historyCursor, limit: 20 });
  assert.deepEqual(extPage2.events.map(event => event.itemId), ['ext-0']);
  assert.equal(extPage2.hasEarlier, false);
  assert.equal(extPage2.historyCursor, null);
  assert.equal(emitted.some(event => event.replay), false, 'paging never emits live IPC events');

  // An in-flight historyPage rejects if the session closes before the provider answers.
  holdLoad = Promise.withResolvers();
  const pending = handles.get('native:history-page')('t', runtimeSessionId, { cursor: memPage.historyCursor, limit: 20 });
  await router.stop('t', runtimeSessionId);
  holdLoad.resolve();
  await assert.rejects(pending, /会话已变化/);
});

test('unavailable native host rejects native:history-page', () => {
  const handles = new Map();
  createNativeHost({}).registerUnavailableNative((name, fn) => handles.set(name, fn));
  assert.throws(() => handles.get('native:history-page')('t', 'r', { cursor: 'mem:1' }), /原生会话暂不可用/);
});

test('a local Claude pane reopened after a restart shows its saved messages from the transcript alone, and opens without them when it cannot be read', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-reopen-'));
  const fake = fakeSdk(), emitted = [], id = fake.sessionId;
  let readable = true;
  fake.sdk.getSessionMessages = async () => {
    if (!readable) throw new Error('synthetic unreadable transcript');
    return [{ type: 'user', uuid: 'old-ask', session_id: id, message: { content: 'Earlier input' } },
      { type: 'assistant', uuid: 'old-answer', session_id: id, message: { id: 'old-answer', content: [{ type: 'text', text: 'Earlier answer' }] } }];
  };
  const claude = createClaudeRuntime({ directory, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  claude.credentials.save('sk-ant-offline-reopen-not-a-real-key');
  const router = createRouter({ claude, settings: { get: () => ({}) }, emit: event => emitted.push(event),
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', kind: 'local', agent, projectId: 'p', terminalId, cwd: directory, providerSessionId: id,
      env: { PATH: '', HOME: directory, CLAUDE_CONFIG_DIR: path.join(directory, 'claude') } }) });
  t.after(async () => { await router.close(); await claude.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const shown = pane => router.snapshot(pane).events.filter(event => event.type === 'item.upsert').map(event => event.payload.content.text);

  const { runtimeSessionId } = await router.start('t', { agent: 'claude', resume: true });
  assert.deepEqual([shown('t'), router.snapshot('t').state], [['Earlier input', 'Earlier answer'], 'idle']);
  assert.equal(fake.calls.length, 0, 'no CLI is started to show them');
  assert.equal(emitted.some(event => event.replay || event.type === 'turn.completed'), false, 'old messages announce nothing');
  await router.stop('t', runtimeSessionId);

  readable = false;
  await router.start('t', { agent: 'claude', resume: true });
  assert.deepEqual([shown('t'), router.snapshot('t').state], [[], 'idle']);
});

test('the window’s resume of a pane main is already opening is that start, and shares its failure', async t => {
  const gate = Promise.withResolvers(), made = [];
  const codex = { create(spec, emit) {
    const stream = createEventStream(spec, emit);
    const runtime = { resume: async () => { await gate.promise; if (spec.terminalId === 'bad') throw new Error('打不开。'); stream.publish('session.state', { state: 'idle', reason: null }); return { providerSessionId: 'saved' }; },
      snapshot: stream.snapshot, close: async () => {} };
    made.push(runtime); return runtime;
  } };
  const router = createRouter({ codex, claude: { usage: { summary: () => ({}) } }, settings: { get: () => ({}) }, emit: () => {},
    resolveSpec: (terminalId, agent) => ({ owner: 'gui', agent, projectId: 'p', terminalId, cwd: '/p', providerSessionId: `saved-${terminalId}` }) });
  t.after(() => router.close());
  const handles = new Map();
  registerIpc({ handle: (name, run) => handles.set(name, run), router, settings: { get: () => ({}) }, claude: { credentials: { status: () => ({ saved: false }) } } });
  const asked = ['good', 'bad'].flatMap(pane => [router.start(pane, { agent: 'codex', resume: true }), handles.get('native:resume')(pane, { agent: 'codex' })]);
  gate.resolve();
  const [first, joined, failed, joinedFailure] = await Promise.allSettled(asked);
  assert.equal(joined.value?.runtimeSessionId, first.value.runtimeSessionId);
  assert.equal(failed.status, 'rejected');
  assert.equal(joinedFailure.reason?.message, failed.reason.message);
  assert.equal(made.length, 2, 'one start for each pane');
});

test('claude prepareResume with silent option archives up to 1000 records without replay IPC storm', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-claude-silent-'));
  const fake = fakeSdk(), emitted = [], id = fake.sessionId;
  fake.sdk.getSessionMessages = async () => [
    ...Array.from({ length: 120 }, (_, i) => ({ type: 'user', uuid: `u-${i}`, session_id: id, message: { content: `Q${i}` } })),
    { type: 'assistant', uuid: 'orphan-turn', session_id: id, message: { id: 'orphan-turn', content: [{ type: 'tool_use', id: 'orphan-tool', name: 'Bash', input: { command: 'echo 1' } }] } },
  ];
  const runtime = createClaudeRuntime({ directory, loadSdk: async () => fake.sdk, resolveExecutable: async () => 'synthetic-only',
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: value => value.toString() } });
  runtime.credentials.save('sk-ant-offline-silent-not-a-real-key');
  const session = runtime.create({ owner: 'gui', agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', cwd: directory,
    providerSessionId: id, env: { PATH: '', HOME: directory, CLAUDE_CONFIG_DIR: path.join(directory, 'claude') } }, event => emitted.push(event));
  t.after(async () => { await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  await session.resume();
  await session.prepareResume({ silent: true });
  assert.equal(emitted.some(event => event.replay), false, 'silent prepareResume emits no replay events');
  const full = session.snapshot().events.filter(event => event.type === 'item.upsert');
  assert.equal(full.length, 121);
  assert.equal(full.find(event => event.itemId === 'orphan-tool')?.payload.status, 'unknown');
});
