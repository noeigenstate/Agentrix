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

test('the exact 4 MiB boundary follows escaped UTF-8 bytes through delta joins, cuts and replacements', () => {
  const first = { itemId: 'first' }, second = { itemId: 'second' };
  for (const cut of [false, true]) {
    const stream = createEventStream({ agent: 'claude', projectId: 'p', terminalId: 't', runtimeSessionId: 'r' }, () => {}, () => 1);
    stream.publish('item.delta', { channel: 'text', text: 'replace me' }, first);
    stream.publish('item.delta', { channel: 'text', text: 'retained' }, second);
    const output = cut ? '😀' + 'a'.repeat(262142) : '中"\\\n\u0001\ud83d';
    stream.publish('item.upsert', { kind: 'command', status: 'running', content: { text: '新', output } }, first);
    stream.turn('next-turn');
    const text = cut ? '\t' : '\ude00abc中文';
    stream.publish('item.delta', { channel: 'output', text }, first);
    const { events } = stream.snapshot();
    assert.deepEqual(events.at(-1).payload.content, { text: '新', output: (output + text).slice(-262144) });

    // Fill the rest with a non-evictable request. The stored events still have their original replay flag.
    const request = stream.publish('request.opened', { requestId: 'hold', prompt: '' });
    const used = [...events, request].reduce((sum, event) => sum + Buffer.byteLength(JSON.stringify({ ...event, replay: false })), 0);
    const prompt = 'x'.repeat(4 * 1024 * 1024 - used);
    const ids = () => stream.snapshot().events.map(event => event.itemId);
    stream.publish('request.opened', { requestId: 'hold', prompt });
    assert.deepEqual(ids(), ['second', 'first', null]);
    stream.publish('request.opened', { requestId: 'hold', prompt: prompt + 'x' });
    assert.deepEqual(ids(), ['second', null], 'replacement keeps the first insertion position for eviction');
  }
});
