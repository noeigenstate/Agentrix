const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createEventStream } = require('../electron/features/native-session/events.cjs');

test('session notices appear once in order across the snapshot and earlier pages without emitting on replay', () => {
  const live = [], stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => live.push(event));
  const notices = [{ code: 'conversation_missing' }, { code: 'sign_in_route', reason: 'invalid_key' }, { code: 'sign_in_route', reason: 'credits_exhausted' }];
  for (const payload of notices) stream.publish('session.notice', payload);
  stream.publish('session.notice', { reason: 'invalid_key', code: 'sign_in_route' });
  const full = stream.snapshot(), tail = stream.snapshot({ tailVisible: 2 });
  assert.deepEqual(full.events.map(event => event.payload), notices);
  assert.deepEqual(tail.events.map(event => event.sequence), [2, 3]);
  const earlier = stream.historyPage({ cursor: tail.historyCursor, limit: 1 });
  assert.deepEqual([...earlier.events, ...tail.events], full.events);
  assert.ok(full.events.every(event => event.replay) && live.length === notices.length && full.lastSequence === live.length);
});

test('a window that loads the end of a conversation gets the running turn\'s list of tasks, and none of a turn that is over', () => {
  const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {});
  const plans = () => stream.snapshot({ tailVisible: 1 }).events.filter(event => event.type === 'plan.updated').map(event => event.payload.steps[0].step);
  const turn = (id, step) => { stream.turn(id); stream.publish('turn.started', {}); if (step) stream.publish('plan.updated', { explanation: null, steps: [{ step, status: 'pending' }] }); };
  turn('one', 'first');
  for (const itemId of ['a', 'b', 'c']) stream.publish('item.upsert', { kind: 'assistant-message', status: 'completed', content: { text: itemId } }, { itemId });
  assert.deepEqual(plans(), ['first']);
  stream.publish('turn.completed', { status: 'completed' });
  turn('two');
  assert.deepEqual(plans(), []);
});

test('the exact 4 MiB boundary follows escaped UTF-8 bytes through head-prefix delta joins, cuts and replacements', () => {
  const first = { itemId: 'first' }, second = { itemId: 'second' };
  for (const mode of ['join', 'cut-split', 'at-cap']) {
    const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1);
    stream.publish('item.delta', { channel: 'text', text: 'replace me' }, first);
    stream.publish('item.delta', { channel: 'text', text: 'retained' }, second);
    const output = mode === 'at-cap' ? '😀' + 'a'.repeat(262142)
      : mode === 'cut-split' ? 'a'.repeat(262143)
        : '中"\\\n\u0001\ud83d';
    stream.publish('item.upsert', { kind: 'command', status: 'running', content: { text: '新', output } }, first);
    stream.turn('next-turn');
    const text = mode === 'at-cap' ? '\tignored' : mode === 'cut-split' ? '😀tail' : '\ude00abc中文';
    stream.publish('item.delta', { channel: 'output', text }, first);
    if (mode === 'cut-split') stream.publish('item.delta', { channel: 'output', text: '\ude00never-joined' }, first);
    const { events } = stream.snapshot();
    assert.deepEqual(events[0].payload.content, { text: '新', output: (output + text).slice(0, 262144) });

    // Fill the rest with a non-evictable request. The stored events still have their original replay flag.
    const request = stream.publish('request.opened', { requestId: 'hold', prompt: '' });
    const used = [...events, request].reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify({ ...event, replay: false })), 0);
    const prompt = 'x'.repeat(4 * 1024 * 1024 - used);
    const ids = () => stream.snapshot().events.map(event => event.itemId);
    stream.publish('request.opened', { requestId: 'hold', prompt });
    assert.deepEqual(ids(), ['first', 'second', null]);
    stream.publish('request.opened', { requestId: 'hold', prompt: prompt + 'x' });
    assert.deepEqual(ids(), ['second', null], 'replacement keeps the first insertion position for eviction');
  }
});

test('deltas past TEXT_LIMIT keep head prefix without rescanning or re-encoding the accumulated body', () => {
  const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1);
  const head = 'HEAD:' + 'a'.repeat(262139);
  stream.publish('item.delta', { channel: 'text', text: head }, { itemId: 'big' });
  const stringify = JSON.stringify;
  let encodedBytes = 0;
  try {
    JSON.stringify = (...args) => { const json = stringify(...args); encodedBytes += Buffer.byteLength(json); return json; };
    for (let i = 0; i < 2000; i++) stream.publish('item.delta', { channel: 'text', text: 'chunk-' + i + '😀' }, { itemId: 'big' });
  } finally { JSON.stringify = stringify; }
  assert.equal(stream.snapshot().events[0].payload.content.text, head);
  assert.ok(encodedBytes < 1024 * 1024, 'expected envelope-only O(N) encoding, got ' + encodedBytes + ' bytes');
});

test('a conversation of 1,200 messages keeps its newest talk in the snapshot, and the word on messages that may not have arrived', () => {
  const stream = createEventStream({ agent: 'claude', transport: 'claude-sdk', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {});
  const receipt = (id, status) => stream.publish('input.receipt', { clientMessageId: id, status });
  receipt('lost', 'unknown'); receipt('back', 'rejected');
  for (let n = 1; n <= 1200; n++) {
    receipt(`c${n}`, 'delivered');
    stream.publish('item.upsert', { kind: 'user-message', status: 'completed', content: { text: `q${n}`, clientMessageId: `c${n}` } }, { itemId: `u${n}` });
    stream.publish('item.upsert', { kind: 'assistant-message', status: 'completed', content: { text: `a${n}` } }, { itemId: `a${n}` });
  }
  const { events, hasEarlier } = stream.snapshot({ tailVisible: 20, tailRaw: 80 }), items = events.filter(event => event.type === 'item.upsert').map(event => event.itemId);
  assert.deepEqual([items.length >= 20, items.at(-1), hasEarlier], [true, 'a1200', true]);
  assert.ok(stream.held().items.length > 600, 'talk and its receipts leave together, oldest first');
  const receipts = events.filter(event => event.type === 'input.receipt').map(event => event.payload.clientMessageId);
  assert.ok(receipts.includes('lost') && receipts.includes('back') && receipts.includes('c1200'), receipts.join());
});

test('reasoning-summary deltas and upserts emit live without consuming or evicting the 4 MiB snapshot cache', () => {
  const live = [], stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, event => live.push(event), () => 1);
  stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'kept answer' } }, { itemId: 'keep' });
  const chunk = '思'.repeat(20000);
  for (let i = 0; i < 120; i++) {
    stream.publish('item.delta', { channel: 'reasoning-summary', text: chunk, index: 0 }, { itemId: `think-${i % 20}` });
  }
  stream.publish('item.upsert', { kind: 'reasoning-summary', status: 'completed', content: { text: chunk } }, { itemId: 'think-0' });
  const snap = stream.snapshot();
  assert.equal(live.length, 122);
  assert.equal(snap.lastSequence, 122);
  assert.deepEqual(snap.events.map(event => event.itemId), ['keep']);
});

test('router-managed stream skips live snapshot encoding while keeping silent replay items and notice dedup', () => {
  const ROUTER_MANAGED = Symbol.for('agentrix.routerManagedStream');
  const live = [];
  const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r', [ROUTER_MANAGED]: true }, event => live.push(event), () => 1);
  stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'replayed' } }, { itemId: 'old', replay: true, silent: true });
  const stringify = JSON.stringify;
  let calls = 0;
  try {
    JSON.stringify = (...args) => { calls++; return stringify(...args); };
    stream.publish('item.delta', { channel: 'text', text: 'hello' }, { itemId: 'live' });
    stream.publish('item.upsert', { kind: 'agent-message', status: 'completed', content: { text: 'hello' } }, { itemId: 'live' });
    stream.publish('session.notice', { code: 'conversation_missing' });
    stream.publish('session.notice', { code: 'conversation_missing' });
  } finally { JSON.stringify = stringify; }
  assert.equal(calls, 0, 'router-managed live events should not run snapshotEntry');
  assert.equal(live.length, 3, 'duplicate session.notice is still deduplicated');
  assert.deepEqual(stream.snapshot().events.map(event => event.itemId), ['old']);
});
