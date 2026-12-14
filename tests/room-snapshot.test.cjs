const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createEventStream } = require('../electron/features/native-session/events.cjs');
const { captureRoomSnapshot, SNAPSHOT_ENTRIES, SNAPSHOT_BYTES } = require('../electron/features/native-session/room-snapshot.cjs');
const { createRoomHistory } = require('../electron/app/room-history.cjs');
const { openMemoryDb } = require('../electron/features/memory/db.cjs');
const { readRoomTimeline } = require('../electron/features/memory/room-timeline.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { assertLatency } = require('./helpers/latency-budget.cjs');
const { initMemoryTestGit } = require('./helpers/memory-test-repo.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const loadPure = rendererLoader({}, /^\.{1,2}\/(?!.*\.(?:json|css)$)/);
const { segmentParts } = loadPure('src/features/room/room-entries.ts');
const { blocks, conversationTurns } = loadPure('src/features/reading/useVisibleTail.ts');
const { opensRound } = loadPure('src/features/reading/result-round.ts');
const { splitQuote } = loadPure('src/features/reading/message-quote.ts');
const { sentTexts } = rendererLoader({ './feed-parts': { opensRound, splitQuote } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/native-session/native-entries.ts');

const at = 1780000000000;
const spec = { owner: 'gui', kind: 'local', projectId: 'fixture', terminalId: 'pane', agent: 'codex', providerSessionId: 'source', runtimeSessionId: 'source-runtime' };

test('room snapshots preserve the app preview reference for a locally generated image', () => {
  const src = 'project-preview://' + 'a'.repeat(48) + '/result.png';
  const source = nativeSource({ count: 0 });
  source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed',
    content: { text: '', images: [src], generated: { path: 'result.png', prompt: 'a diagram' } } }, { itemId: 'generated' });
  const snapshot = captureRoomSnapshot(source, source.stream);
  assert.equal(snapshot.entries[0]?.blocks[0].items[0].src, src);
});

function nativeSource({ image, count = 180 } = {}) {
  const stream = createEventStream(spec, () => {}, () => at);
  for (let index = 0; index < count; index++) {
    stream.turn('turn-' + index);
    stream.publish('item.upsert', { kind: 'command', status: 'completed',
      content: { command: 'git status', output: 'line\n'.repeat(820) } }, { itemId: 'step-' + index });
  }
  if (image) stream.publish('item.upsert', { kind: 'agent-message', status: 'completed',
    content: { text: '', images: [image] } }, { itemId: 'picture' });
  return { stream, spec, record: { inputs: new Map(), roomStartedAt: at } };
}

test('room snapshots keep the newest steps, respect both ceilings and include loaded images', () => {
  const short = nativeSource();
  const counted = captureRoomSnapshot(short, short.stream);
  assert.equal(counted.entries.length, SNAPSHOT_ENTRIES);
  assert.equal(counted.entries[0].id, 'step-60');
  const image = 'data:image/png;base64,' + 'a'.repeat(840_000);
  const source = nativeSource({ image });
  const bounded = captureRoomSnapshot(source, source.stream);
  assert.ok(bounded.entries.length < SNAPSHOT_ENTRIES);
  assert.ok(bounded.bytes <= SNAPSHOT_BYTES);
  assert.equal(bounded.entries.at(-1).blocks[0].items[0].src, image);
  assert.equal(bounded.entries.at(-2).blocks[0].entries[0].label, 'git status');
});

test('normal quit waits for the room journal after native sessions settle', async () => {
  const native = Promise.withResolvers(), flushing = Promise.withResolvers(), written = Promise.withResolvers(), quit = Promise.withResolvers();
  let beforeQuit, flushes = 0, quits = 0;
  registerQuit({
    app: { on: (_name, listener) => { beforeQuit = listener; }, quit: () => { quits++; quit.resolve(); } },
    platform: process.platform, quitting: true, report: assert.fail, sessions: new Map(),
    nativeSessions: { close: () => native.promise },
    flushRooms: () => { flushes++; flushing.resolve(); return written.promise; },
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} }, disposeClaudeAccounts() {},
    disposeDispatchInbox() {}, workerTerminals: { closeAll() {} }, cleanupAskpass() {}, dashboard: { waitForQuit() {} },
  });
  beforeQuit({ preventDefault() {} });
  assert.equal(flushes, 0);
  native.resolve();
  await flushing.promise;
  assert.equal(quits, 0);
  written.resolve();
  await quit.promise;
  assert.equal(quits, 1);
});

function roomDirectory(t) {
  const output = path.join(__dirname, '../.test-output');
  fs.mkdirSync(output, { recursive: true });
  const parent = fs.realpathSync(output);
  const root = fs.mkdtempSync(path.join(parent, 'room-fixture-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  initMemoryTestGit(root);
  return root;
}

function roomWithTimeline(t, db, source, snapshot) {
  const project = { id: spec.projectId };
  const room = createRoomHistory({
    userData: roomDirectory(t), findTerminal: () => ({ project }), getSession: () => null, report: assert.fail,
    memory: { openProjectMemory: (_project, _operation, data) => readRoomTimeline(db, data) },
  });
  room.commit(source, { ...source.spec, agent: 'agy', providerSessionId: 'target', runtimeSessionId: 'target-runtime' },
    at + 20_000, { snapshot, sourceRoles: [], targetRoles: [] });
  return room;
}

function timelineFixtures(db, agent) {
  const insert = db.prepare(`INSERT INTO timeline (id,kind,speaker_kind,speaker_agent,provider_session_id,turn_id,body,provenance,
    occurred_at,recorded_at,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const kinds = { owner: 'owner_ask', unknown: 'session_input', system: 'system_notice', orchestrator: 'orchestrator_reply' };
  return (id, speaker, body, offset, { terminalId = spec.terminalId, session = spec.providerSessionId, turnId = null, imageCount = 0, metadata = {} } = {}) => {
    const provenance = speaker === 'owner' ? 'hook_user_prompt' : 'transcript_backfill';
    insert.run(id, kinds[speaker], speaker, agent, session, turnId, body, provenance, at + offset, at + offset,
      JSON.stringify({ terminalId, imageCount, ...metadata }));
  };
}

test('snapshot keeps system notices as hidden markers so reply, notice and reply-to-notice stay two separate answers in the view', async t => {
  const source = nativeSource({ count: 0 });
  source.record.roomInputs = new Map([['ask-1', { text: '发布了吗' }]]);
  source.stream.turn('t1');
  source.stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: '发布了吗', clientMessageId: 'ask-1' } },
    { itemId: 'ask-1', occurredAtMs: at + 100 });
  source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '还没发布' } },
    { itemId: 'reply-1', occurredAtMs: at + 200 });
  source.stream.turn('t2');
  source.stream.publish('item.upsert', { kind: 'user-message', status: 'completed',
    content: { text: '[Agentrix] Role run r1 has ended (exit, exit 0). Read it with role_result and report to the owner.', clientMessageId: 'wake-1', internal: true } },
    { itemId: 'wake-1', occurredAtMs: at + 300 });
  source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: '通知都处理过了' } },
    { itemId: 'reply-2', occurredAtMs: at + 400 });
  source.stream.turn('t3');
  source.stream.publish('item.upsert', { kind: 'user-message', status: 'completed',
    content: { text: '[Agentrix] CI watch 2a8b84f completed: passed 1, failed 0, skipped 0. Check it with sync_ci and report to the owner.', internal: true } },
    { itemId: 'ci-replay', replay: true, occurredAtMs: at + 500 });
  source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'CI 已全部通过' } },
    { itemId: 'reply-3', occurredAtMs: at + 600 });

  const snapshot = captureRoomSnapshot(source, source.stream);
  assert.deepEqual(snapshot.entries.map(entry => [entry.id, entry.actor, !!entry.internal]), [
    ['ask-1', 'owner', false], ['reply-1', 'agent', false], ['wake-1', 'system', true],
    ['reply-2', 'agent', false], ['ci-replay', 'system', true], ['reply-3', 'agent', false],
  ]);
  const project = { id: spec.projectId }, emptyMemory = { openProjectMemory: () => ({ available: true, rows: [], matches: [] }) };
  const room = createRoomHistory({
    userData: roomDirectory(t), findTerminal: () => ({ project }), getSession: () => null, report: assert.fail, memory: emptyMemory,
  });
  room.commit(source, { ...source.spec, agent: 'agy', providerSessionId: 'target', runtimeSessionId: 'target-runtime' },
    at + 20_000, { snapshot, sourceRoles: [], targetRoles: [] });
  try {
    const { segments: [group] } = await room.history(spec.projectId, spec.terminalId);
    assert.deepEqual(group.entries.map(entry => [entry.id.replace('source-runtime:snapshot:', ''), entry.speaker]), [
      ['ask-1', { kind: 'owner' }], ['reply-1', group.entries[1].speaker], ['wake-1', { kind: 'system', source: 'notice' }],
      ['reply-2', group.entries[3].speaker], ['ci-replay', { kind: 'system', source: 'notice' }], ['reply-3', group.entries[5].speaker],
    ]);
    assert.equal(group.entries[2].mentionsOwner, undefined);
    const [feed] = segmentParts(group);
    assert.deepEqual(feed.entries.map(entry => [entry.id.replace('source-runtime:snapshot:', ''), !!entry.internal]), [
      ['ask-1', false], ['reply-1', false], ['wake-1', true], ['reply-2', false], ['ci-replay', true], ['reply-3', false],
    ]);
    const turns = conversationTurns(blocks(feed.entries, true), 0, true);
    assert.deepEqual(turns.map(turn => turn.kind === 'user' ? ['user', turn.entry.text] : ['agent', turn.blocks.map(block => block.entry.text)]), [
      ['user', '发布了吗'], ['agent', ['还没发布']], ['agent', ['通知都处理过了']], ['agent', ['CI 已全部通过']],
    ]);
    assert.deepEqual(sentTexts(feed.entries, []), ['发布了吗']);
  } finally { await room.flush(); }
});

test('switched native history matches a system input and consumes each durable reply once', async t => {
  using db = openMemoryDb(':memory:');
  assert.equal(db.available, true);
  const add = timelineFixtures(db, 'codex');
  add('notice', 'system', 'Worker has finished', 400, { turnId: 'turn' });
  add('reply', 'orchestrator', 'Lead confirms', 500, { turnId: 'turn' });
  add('first-reply', 'orchestrator', 'Repeated reply', 2600);
  add('second-reply', 'orchestrator', 'Repeated reply', 3800);
  add('sole-reply', 'orchestrator', 'Hello again', 5000);
  add('whole-turn', 'orchestrator', 'First part\n\nSecond part', 6500, { turnId: 'whole-turn' });
  const source = nativeSource({ count: 0 });
  source.stream.turn('turn');
  source.stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: 'Worker has finished' } }, { itemId: 'notice-item' });
  source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Lead confirms' } }, { itemId: 'reply-item' });
  source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'Another reply in this turn' } }, { itemId: 'extra-reply' });
  for (const [offset, body] of [[2200, 'Repeated reply'], [3500, 'Repeated reply'], [4900, 'Hello again'], [5400, 'Hello again']]) {
    source.stream.turn('turn-' + offset);
    source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: body } },
      { itemId: 'reply-' + offset, occurredAtMs: at + offset });
  }
  source.stream.turn('whole-turn');
  for (const [offset, body] of [[6000, 'First part'], [6200, 'Second part']]) {
    source.stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: body } },
      { itemId: 'reply-' + offset, occurredAtMs: at + offset });
  }
  const snapshot = captureRoomSnapshot(source, source.stream);
  const room = roomWithTimeline(t, db, source, snapshot);
  try {
    const { segments: [{ entries }] } = await room.history(spec.projectId, spec.terminalId);
    assert.deepEqual(entries.map(entry => entry.id), [
      'snapshot:extra-reply', 'record:notice', 'record:reply', 'record:first-reply', 'record:second-reply', 'record:sole-reply', 'snapshot:reply-5400',
      'record:whole-turn',
    ].map(id => 'source-runtime:' + id));
    assert.deepEqual(entries[1].speaker, { kind: 'system', source: 'notice' });
  } finally { await room.flush(); }
});

test('room snapshot and switch commit stay within the latency budget', async t => {
  const root = roomDirectory(t);
  const source = nativeSource({ image: 'data:image/png;base64,' + 'a'.repeat(840_000) });
  const room = createRoomHistory({ userData: root, report: assert.fail });
  const sourceRoles = [{ id: 'orchestrator', name: 'Lead' }, { id: 'developer', name: 'Developer' }];
  const runIds = Array.from({ length: 32 }, (_, index) => 'run-' + index);
  const total = [];
  for (let index = 0; index < 150; index++) {
    const terminalId = 'pane-' + index;
    const boundSource = { ...source, spec: { ...source.spec, terminalId } };
    const next = { ...boundSource.spec, agent: 'agy', providerSessionId: 'target', runtimeSessionId: 'target-runtime' };
    room.observe(boundSource.spec, at, { roles: sourceRoles });
    await room.flush();
    const start = performance.now();
    const snapshot = captureRoomSnapshot(boundSource, source.stream);
    room.commit(boundSource, next, at + 1, { snapshot, sourceRoles, targetRoles: sourceRoles, runIds });
    const done = performance.now();
    await room.flush();
    if (index < 20) continue;
    total.push(done - start);
  }
  total.sort((a, b) => a - b);
  assertLatency(t, 'Snapshot capture and switch commit, P95', total[Math.ceil(total.length * 0.95) - 1], 25);
});

test('only an explicit new conversation hides older history, also after the journal is replayed', async t => {
  const root = roomDirectory(t), project = { id: spec.projectId };
  const memory = { openProjectMemory: () => ({ available: true, rows: [], matches: [] }) };
  const open = () => createRoomHistory({ userData: root, findTerminal: () => ({ project }), getSession: () => null, report: assert.fail, memory });
  const lead = name => ({ ...spec, providerSessionId: name, runtimeSessionId: name + '-runtime' });
  const shown = async room => (await room.history(spec.projectId, spec.terminalId)).segments.map(group => group.segment.providerSessionId);
  const room = open();
  room.observe(lead('a'), at);
  room.observe(lead('b'), at + 1);
  assert.deepEqual(await shown(room), ['a'], 'an observed provider change keeps the older conversation');
  room.commit({ spec: lead('b') }, lead('c'), at + 2, { sourceRoles: [], targetRoles: [], newConversation: true });
  assert.deepEqual(await shown(room), [], 'an explicit new conversation shows none of the old one');
  room.observe(lead('d'), at + 3);
  assert.deepEqual(await shown(room), ['c'], 'a later observed change pages back only to the explicit boundary');
  await room.flush();
  assert.deepEqual(await shown(open()), ['c'], 'the replayed journal keeps the explicit boundary');
});
