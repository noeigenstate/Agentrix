// Rules of section 8 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealth } from '../src/services/health.js';

const code = (wanted) => (error) => error.code === wanted;
const needs = (...ids) => ids.map((id) => ({ id, hard: true }));
const ids = ({ changes }) => changes.map(({ id, to }) => `${id} ${to}`);

function chain() {
  const health = createHealth();
  for (const id of ['a', 'b', 'c']) health.setNode({ id });
  return health;
}

test('8.3 8.4 lost members leave a pool in doubt, soft needs never pass on doubt', () => {
  const health = chain();
  health.setNode({ id: 'pool', pools: [{ ids: ['a', 'b', 'c'], least: 2 }] });
  health.setNode({ id: 'top', needs: [{ id: 'pool', hard: false }] });
  health.report({ id: 'a', status: 'down' });
  assert.deepEqual(ids(health.report({ id: 'b', status: 'lost' })), ['b lost', 'pool lost']);
  assert.deepEqual(ids(health.report({ id: 'b', status: 'down' })), ['b down', 'pool down', 'top warn']);
});

test('8.5 8.6 only what makes it as bad as it is is to blame', () => {
  const health = chain();
  health.setNode({ id: 'top', needs: needs('a', 'b', 'c') });
  health.report({ id: 'a', status: 'warn' });
  health.report({ id: 'b', status: 'down' });
  health.report({ id: 'top', status: 'warn' });
  health.pin({ id: 'c', status: 'down' });
  assert.deepEqual(health.look({ id: 'top' }).causes, ['b', 'c']);
  assert.throws(() => health.why({ id: 'top', cause: 'a' }), code('STATE'));
  health.pin({ id: 'top', status: 'warn' });
  assert.deepEqual(health.look({ id: 'top' }).causes, ['top']);
});

test('8.8 the shortest circle is told', () => {
  const health = chain();
  health.setNode({ id: 'b', needs: needs('a') });
  health.setNode({ id: 'c', needs: needs('a') });
  health.setNode({ id: 'd', needs: needs('c', 'b') });
  assert.throws(() => health.setNode({ id: 'a', needs: needs('d') }), (error) => error.code === 'LOOP' && error.path.join() === 'a,d,b,a');
  assert.throws(() => health.removeNode({ id: 'a' }), (error) => error.code === 'STATE' && error.users.join() === 'b,c');
});

test('8.1 8.10 rewriting keeps the report, and new or removed nodes are logged', () => {
  const health = chain();
  health.report({ id: 'a', status: 'warn', note: 'hot' });
  assert.deepEqual(health.setNode({ id: 'z', needs: needs('a') }).changes, [{ seq: 5, id: 'z', from: null, to: 'warn', because: 'z' }]);
  assert.deepEqual(ids(health.setNode({ id: 'a' })), []);
  assert.equal(health.look({ id: 'a' }).note, 'hot');
  assert.deepEqual(health.removeNode({ id: 'z' }).changes, [{ seq: 6, id: 'z', from: 'warn', to: null, because: 'z' }]);
});

test('8.12 8.13 supposing respects pins, critical looks past them', () => {
  const health = chain();
  health.setNode({ id: 'top', needs: needs('a'), pools: [{ ids: ['b', 'c'], least: 1 }] });
  health.pin({ id: 'a', status: 'ok' });
  assert.deepEqual(health.whatIf({ reports: [{ id: 'a', status: 'down' }] }), { changes: [] });
  assert.deepEqual(health.critical({ id: 'top' }), ['a', 'top']);
});
