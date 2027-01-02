import test from 'node:test';
import assert from 'node:assert/strict';
import { createHealth } from '../src/services/health.js';

const code = (wanted) => (error) => error.code === wanted;
const hard = (...ids) => ids.map((id) => ({ id, hard: true }));

// shop needs web and, less badly, mail; web needs one of two machines.
function house() {
  const health = createHealth();
  for (const id of ['m1', 'm2', 'mail']) health.setNode({ id });
  health.setNode({ id: 'web', pools: [{ ids: ['m1', 'm2'], least: 1 }] });
  health.setNode({ id: 'shop', needs: [{ id: 'mail', hard: false }, ...hard('web')] });
  return health;
}

test('what breaks is felt by those who need it', () => {
  const health = house();
  assert.deepEqual(health.report({ id: 'mail', status: 'down' }), { changes: [
    { seq: 6, id: 'mail', from: 'ok', to: 'down', because: 'mail' }, { seq: 7, id: 'shop', from: 'ok', to: 'warn', because: 'mail' },
  ] });
  assert.deepEqual(health.board().slice(0, 2), [{ id: 'mail', status: 'down' }, { id: 'shop', status: 'warn' }]);
});

test('a pool lives as long as enough members do', () => {
  const health = house();
  health.report({ id: 'm1', status: 'down' });
  assert.equal(health.look({ id: 'web' }).status, 'warn');
  health.report({ id: 'm2', status: 'down' });
  assert.equal(health.look({ id: 'shop' }).status, 'down');
  assert.deepEqual(health.look({ id: 'shop' }).causes, ['m1', 'm2']);
  assert.deepEqual(health.why({ id: 'shop', cause: 'm2' }), { path: ['shop', 'web', 'm2'] });
});

test('a pinned node stays as it is pinned', () => {
  const health = house();
  health.pin({ id: 'web', status: 'ok' });
  for (const id of ['m1', 'm2']) health.report({ id, status: 'down' });
  assert.equal(health.look({ id: 'shop' }).status, 'ok');
});

test('asking what would happen changes nothing', () => {
  const health = house();
  assert.deepEqual(health.whatIf({ reports: [{ id: 'web', status: 'down' }] }), {
    changes: [{ id: 'shop', from: 'ok', to: 'down' }, { id: 'web', from: 'ok', to: 'down' }],
  });
  assert.equal(health.look({ id: 'shop' }).status, 'ok');
  assert.deepEqual(health.critical({ id: 'shop' }), ['shop', 'web']);
});

test('the order to start in, and no circles', () => {
  const health = house();
  assert.deepEqual(health.levels(), [['m1', 'm2', 'mail'], ['web'], ['shop']]);
  assert.throws(() => health.setNode({ id: 'm1', needs: hard('shop') }), code('LOOP'));
  assert.throws(() => health.removeNode({ id: 'web' }), code('STATE'));
});
