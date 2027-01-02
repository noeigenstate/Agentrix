// Rules of section 5 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroups } from '../src/services/groups.js';

const code = (wanted) => (error) => error.code === wanted;
const is = (name, value, op = 'is') => ({ name, op, value });
const sent = ({ sends }) => sends.map(({ at, reason, firing, resolved }) => `${at} ${reason} ${firing.map((one) => one.n)}|${resolved.map((one) => one.n)}`);

function open(options = {}) {
  const groups = createGroups({ by: ['site'], wait: 10, interval: 10, repeat: 100, ...options });
  const alert = (at, n, more = {}) => sent(groups.alert({ at, labels: { n }, status: 'firing', ...more }));
  return { groups, alert, tick: (at) => sent(groups.tick({ at })) };
}

test('5.2 5.3 5.10 an alert may run out at the very check, and a missing label is an empty one', () => {
  const { groups, alert, tick } = open();
  alert(0, 'a', { ttl: 20 });
  alert(0, 'b');
  assert.deepEqual(groups.groups()[0].group, { site: '' });
  assert.deepEqual(tick(20), ['10 new a,b|', '20 change b|a']);
});

test('5.4 no wait means at once', () => {
  const { alert } = open({ wait: 0 });
  assert.deepEqual(alert(5, 'a'), ['5 new a|']);
});

test('5.5 5.6 5.9 a silenced end is forgotten without a word, a silenced alert comes back with the repeat', () => {
  const { groups, alert, tick } = open();
  for (const n of ['a', 'b']) alert(0, n);
  tick(10);
  groups.silence({ at: 11, matchers: [is('n', '', 'starts')], start: 0, end: 50 });
  groups.alert({ at: 12, labels: { n: 'a' }, status: 'resolved' });
  assert.deepEqual(tick(109), []);
  assert.deepEqual(tick(110), ['110 repeat b|']);
  assert.equal(groups.alerts().length, 1);
});

test('5.3 an alert that returns before the check is no news', () => {
  const { groups, alert, tick } = open();
  alert(0, 'a');
  tick(10);
  groups.alert({ at: 11, labels: { n: 'a' }, status: 'resolved' });
  alert(12, 'a');
  assert.deepEqual(tick(30), []);
  assert.deepEqual([groups.alerts()[0].since, groups.alerts()[0].told], [12, true]);
});

test('5.8 the held back hold others back, but never themselves', () => {
  const { groups, alert, tick } = open({ inhibit: [{ source: [is('n', 'c', 'not')], target: [is('n', 'a', 'not')], equal: ['site'] }] });
  for (const n of ['a', 'b', 'c']) alert(0, n);
  assert.deepEqual(groups.alerts().map(({ inhibitedBy }) => inhibitedBy.map(({ n }) => n)), [[], ['a'], ['a', 'b']]);
  assert.deepEqual(tick(10), ['10 new a|']);
});

test('5.11 a silence that has not begun is removed', () => {
  const { groups } = open(), later = { matchers: [is('n', 'a')], start: 50, end: 60 };
  groups.silence({ at: 0, ...later });
  groups.silence({ at: 0, ...later, start: 0 });
  groups.unsilence({ at: 5, id: 'S1' });
  groups.unsilence({ at: 5, id: 'S2' });
  assert.deepEqual(groups.silences().map(({ id, end, state }) => [id, end, state]), [['S2', 5, 'over']]);
  assert.throws(() => groups.unsilence({ at: 6, id: 'S2' }), code('STATE'));
});
