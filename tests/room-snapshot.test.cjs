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

test('switched terminal history keeps durable speakers, repeated owner messages and their pictures across pages', async t => {
  using db = openMemoryDb(':memory:');
  assert.equal(db.available, true);
  const add = timelineFixtures(db, 'claude');
  add('owner-first', 'owner', 'Repeat this\n verbatim ', 1500, { imageCount: 1 });
  add('owner-second', 'owner', 'Repeat this\n verbatim ', 3000, { imageCount: 1 });
  add('role-notice', 'system', 'Worker has finished', 4800);
  add('lead-reply', 'orchestrator', 'Lead confirms', 6000);
  add('unproved', 'unknown', 'Unverified input', 8000);
  add('other-pane', 'owner', 'Unverified input', 8500, { terminalId: 'other' });
  add('other-session', 'owner', 'Unverified input', 8500, { session: 'other' });
  const image1 = 'data:image/png;base64,b25l', image2 = 'data:image/png;base64,dHdv';
  const source = { spec: { ...spec, agent: 'claude' }, identity: { activitySince: at } };
  const snapshot = captureRoomSnapshot(source, null, [
    { id: 'first', role: 'user', text: 'Repeat this\n verbatim', original: 'Repeat this\n verbatim ', at: at + 1000, images: [image1] },
    { id: 'second', role: 'user', text: 'Repeat this\n verbatim', original: 'Repeat this\n verbatim ', at: at + 2700, images: [image2] },
    { id: 'notice', role: 'user', text: 'Worker has finished', at: at + 5000 },
    { id: 'reply', role: 'assistant', text: 'Lead confirms', at: at + 6900 },
    { id: 'unknown', role: 'user', text: 'Unverified input', at: at + 8500 },
  ]);
  const room = roomWithTimeline(t, db, source, snapshot);
  const entries = [];
  try {
    let cursor = null;
    do {
      const page = await room.history(spec.projectId, spec.terminalId, cursor, 2);
      entries.unshift(...page.segments[0].entries);
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(entries.map(entry => [
      entry.id, entry.speaker.kind, entry.provenance, entry.blocks[1]?.items[0]?.src,
    ]), [
      ['source-runtime:record:owner-first', 'owner', 'owner_hook', image1],
      ['source-runtime:record:owner-second', 'owner', 'owner_hook', image2],
      ['source-runtime:record:role-notice', 'system', 'transcript', undefined],
      ['source-runtime:record:lead-reply', 'agent', 'transcript', undefined],
      ['source-runtime:record:unproved', 'unconfirmed_input', 'unconfirmed', undefined],
    ]);
  } finally { await room.flush(); }
});

test('switched history keeps system wake-ups as hidden markers, drops suppressed self-check answers and unpaired queues, and keeps unproved owner input', async t => {
  using db = openMemoryDb(':memory:');
  const add = timelineFixtures(db, 'claude');
  add('wake', 'system', 'Lead, a role has finished', 1000, { metadata: { internalKind: 'role_wake' } });
  add('check', 'system', 'Check the CI run', 1500, { metadata: { internalKind: 'scheduled_queue' } });
  add('quiet', 'orchestrator', 'No changes.', 2000, { metadata: { internalTurn: 'scheduled_queue', suppressedNoChange: true } });
  add('terminal-in:claude:source:queue-operation:2500:abc', 'unknown', 'Queued self-check', 2500);
  add('old-wake', 'unknown', '[Agentrix] Role run abc finished', 3000);
  add('old-ci', 'system', '[Agentrix] CI watch ended: passed', 3500);
  add('old-mode', 'system', "Agentrix: the owner has just switched this conversation's mode, which replaces the mode you were told before.", 3750);
  add('old-task', 'system', '<task-notification>Background check</task-notification>', 4000);
  add('old-owner', 'unknown', 'Please look at the build', 4500);
  add('notice', 'system', 'Worker has finished', 5000);
  add('report', 'orchestrator', 'CI passed; ready to release', 5500, { metadata: { internalTurn: 'scheduled_queue' } });
  const source = { spec: { ...spec, agent: 'claude' }, identity: { activitySince: at } };
  const snapshot = captureRoomSnapshot(source, null, [
    { id: 'live-check', role: 'user', text: 'Check the CI run', at: at + 1600 },
    { id: 'live-wake', role: 'user', text: 'Lead, a role has finished', at: at + 900, internal: true },
    { id: 'live-quiet', role: 'assistant', text: 'No changes.', at: at + 2100 },
  ]);
  assert.deepEqual(snapshot.entries.map(entry => [entry.id, entry.actor, !!entry.internal]), [
    ['live-wake', 'system', true], ['live-check', 'unconfirmed_input', false], ['live-quiet', 'agent', false],
  ]);
  const room = roomWithTimeline(t, db, source, snapshot);
  try {
    const { segments: [{ entries }] } = await room.history(spec.projectId, spec.terminalId);
    assert.deepEqual(entries.map(entry => [entry.id.replace('source-runtime:', ''), entry.speaker.kind]), [
      ['record:wake', 'system'], ['record:check', 'system'], ['record:old-wake', 'system'], ['record:old-ci', 'system'],
      ['record:old-mode', 'system'], ['record:old-task', 'system'], ['record:old-owner', 'unconfirmed_input'],
      ['record:notice', 'system'], ['record:report', 'agent'],
    ]);
  } finally { await room.flush(); }
});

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
    const turns = conversationTurns(blocks(feed.entries, true), 0, undefined, true);
    assert.deepEqual(turns.map(turn => turn.kind === 'user' ? ['user', turn.entry.text] : ['agent', turn.blocks.map(block => block.entry.text)]), [
      ['user', '发布了吗'], ['agent', ['还没发布']], ['agent', ['通知都处理过了']], ['agent', ['CI 已全部通过']],
    ]);
    assert.deepEqual(sentTexts(feed.entries, []), ['发布了吗']);
  } finally { await room.flush(); }
});

test('terminal snapshot with roleNoticeSender and reopened timeline-only history both keep notice replies separate', async t => {
  const noticeText = '[Agentrix] Role run r1 has ended (exit, exit 0). Read it with role_result and report to the owner.';
  const terminalSource = { spec: { ...spec, agent: 'claude' }, identity: { activitySince: at, conversation: { snapshot: () => [
    { id: 'a1', role: 'assistant', text: '先回答这一句', at: at + 100 },
    { id: 'u:notice', role: 'user', text: noticeText, at: at + 200 },
    { id: 'a2', role: 'assistant', text: '再汇报角色结果', at: at + 300 },
  ] } } };
  const mapEntry = entry => entry.id === 'u:notice' ? { ...entry, sender: { kind: 'system' }, internal: true } : entry;
  const terminalSnap = captureRoomSnapshot(terminalSource, null, [], mapEntry);
  assert.deepEqual(terminalSnap.entries.map(entry => [entry.id, entry.actor, !!entry.internal]), [
    ['a1', 'agent', false], ['u:notice', 'system', true], ['a2', 'agent', false],
  ]);

  using db = openMemoryDb(':memory:');
  const add = timelineFixtures(db, 'claude');
  add('a1', 'orchestrator', '先回答这一句', 100);
  add('wake', 'system', noticeText, 200, { metadata: { internalKind: 'role_wake' } });
  add('a2', 'orchestrator', '再汇报角色结果', 300);
  const userData = roomDirectory(t), project = { id: spec.projectId };
  const commitRoom = createRoomHistory({
    userData, findTerminal: () => ({ project }), getSession: () => null, report: assert.fail,
    memory: { openProjectMemory: () => ({ available: true, rows: [], matches: [] }) },
  });
  commitRoom.commit(terminalSource, { ...terminalSource.spec, agent: 'agy', providerSessionId: 'target', runtimeSessionId: 'target-runtime' },
    at + 20_000, { snapshot: terminalSnap, sourceRoles: [], targetRoles: [] });
  let fromSnapshot;
  try { fromSnapshot = await commitRoom.history(spec.projectId, spec.terminalId); }
  finally { await commitRoom.flush(); }

  const reopened = createRoomHistory({
    userData, findTerminal: () => ({ project }), getSession: () => null, report: assert.fail,
    memory: { openProjectMemory: (_project, _operation, data) => readRoomTimeline(db, data) },
  });
  let fromTimeline;
  try { fromTimeline = await reopened.history(spec.projectId, spec.terminalId); }
  finally { await reopened.flush(); }

  for (const [label, page] of [['snapshot', fromSnapshot], ['reopened timeline', fromTimeline]]) {
    const [feed] = segmentParts(page.segments[0]);
    const turns = conversationTurns(blocks(feed.entries, true), 0, undefined, true);
    assert.deepEqual(turns.map(turn => turn.kind === 'agent' ? turn.blocks.map(block => block.entry.text) : turn.entry.text),
      [['先回答这一句'], ['再汇报角色结果']], label);
    assert.deepEqual(sentTexts(feed.entries, []), [], label);
  }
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
