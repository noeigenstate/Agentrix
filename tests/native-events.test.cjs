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
