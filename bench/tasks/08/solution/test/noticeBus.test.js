import test from 'node:test';
import assert from 'node:assert/strict';
import { NotFoundError, ValidationError } from '../src/core/errors.js';
import { createNoticeBus } from '../src/core/noticeBus.js';
import { setup } from './helpers.js';

test('publish validates, stores and numbers notices across instances', t => {
  const env = setup(t);
  const bus = createNoticeBus(env.dataDir, { now: env.now });
  assert.throws(() => bus.publish({ type: 'Hold', memberId: 'MB-0001', message: 'x' }), ValidationError);
  assert.throws(() => bus.publish({ type: 'hold.ready', memberId: 'MB-0001', message: 'x', payload: [] }), ValidationError);
  const first = bus.publish({ type: ' hold.ready ', memberId: 'MB-0001', message: 'Ready' });
  assert.deepEqual(first, {
    id: 'NT-0001', type: 'hold.ready', memberId: 'MB-0001', message: 'Ready', payload: {}, createdAt: '2026-03-01T10:00:00.000Z', readAt: null,
  });
  assert.equal(createNoticeBus(env.dataDir, { now: env.now }).publish({ type: 'fine.paid', memberId: 'MB-0002', message: 'Paid' }).id, 'NT-0002');
  assert.deepEqual(bus.list({ type: 'fine.paid' }).map(item => item.id), ['NT-0002']);
});

test('markRead keeps the first time; markAllRead and unread counts', t => {
  const env = setup(t);
  const bus = createNoticeBus(env.dataDir, { now: env.now });
  bus.publish({ type: 'hold.ready', memberId: 'MB-0001', message: 'a' });
  bus.publish({ type: 'hold.ready', memberId: 'MB-0001', message: 'b' });
  const read = bus.markRead('NT-0001').readAt;
  env.setDay('2026-03-02');
  assert.equal(bus.markRead('NT-0001').readAt, read);
  assert.throws(() => bus.markRead('NT-0009'), NotFoundError);
  assert.equal(bus.getUnreadCount('MB-0001'), 1);
  assert.deepEqual(bus.markAllRead('MB-0001'), { memberId: 'MB-0001', markedCount: 1 });
  assert.equal(bus.getUnreadCount('MB-0001'), 0);
});

test('subscribers get copies in order and a throwing one does not stop the rest', t => {
  const env = setup(t);
  const bus = createNoticeBus(env.dataDir, { now: env.now });
  const seen = [];
  const stop = bus.subscribe(notice => { seen.push(`a:${notice.id}`); throw new Error('ignored'); });
  bus.subscribe(notice => seen.push(`b:${notice.id}`));
  bus.publish({ type: 'hold.ready', memberId: 'MB-0001', message: 'a' });
  stop();
  stop();
  bus.publish({ type: 'hold.ready', memberId: 'MB-0001', message: 'b' });
  assert.deepEqual(seen, ['a:NT-0001', 'b:NT-0001', 'b:NT-0002']);
  assert.throws(() => bus.subscribe('nope'), ValidationError);
});
