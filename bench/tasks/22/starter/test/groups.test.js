import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroups } from '../src/services/groups.js';

const OPTIONS = { by: ['site'], wait: 30, interval: 60, repeat: 600 };
const disk = { site: 'north', name: 'disk' }, power = { site: 'north', name: 'power' };
const code = (wanted) => (error) => error.code === wanted;
const sent = ({ sends }) => sends.map(({ at, reason, firing, resolved }) => `${at} ${reason} ${firing.length} ${resolved.length}`);

function quietNight(options = {}) {
  const groups = createGroups({ ...OPTIONS, ...options });
  groups.alert({ at: 100, labels: disk, status: 'firing' });
  return groups;
}

test('alerts of one group go out together after the wait', () => {
  const groups = quietNight();
  groups.alert({ at: 110, labels: power, status: 'firing' });
  assert.deepEqual(groups.tick({ at: 130 }), {
    sends: [{ seq: 1, at: 130, reason: 'new', group: { site: 'north' }, firing: [disk, power], resolved: [] }],
  });
});

test('later news goes out at the next check, and old news now and then', () => {
  const groups = quietNight();
  assert.deepEqual(sent(groups.tick({ at: 130 })), ['130 new 1 0']);
  groups.alert({ at: 140, labels: power, status: 'firing' });
  assert.deepEqual(sent(groups.tick({ at: 800 })), ['190 change 2 0', '790 repeat 2 0']);
});

test('the end of an alert is told once', () => {
  const groups = quietNight();
  groups.tick({ at: 130 });
  groups.alert({ at: 150, labels: disk, status: 'resolved' });
  assert.deepEqual(sent(groups.tick({ at: 1000 })), ['190 change 0 1']);
  assert.deepEqual(groups.groups(), []);
});

test('a silence keeps an alert back', () => {
  const groups = quietNight();
  assert.deepEqual(groups.silence({ at: 110, matchers: [{ name: 'name', op: 'is', value: 'disk' }], start: 110, end: 500 }), { id: 'S1', sends: [] });
  assert.deepEqual(groups.tick({ at: 400 }), { sends: [] });
  assert.deepEqual(groups.alerts()[0].silencedBy, ['S1']);
  assert.throws(() => groups.unsilence({ at: 400, id: 'S2' }), code('NOT_FOUND'));
});

test('a worse alert holds back the ones it explains', () => {
  const groups = quietNight({ inhibit: [{
    source: [{ name: 'name', op: 'is', value: 'power' }], target: [{ name: 'name', op: 'is', value: 'disk' }], equal: ['site'],
  }] });
  groups.alert({ at: 110, labels: power, status: 'firing' });
  assert.deepEqual(groups.tick({ at: 130 }).sends[0].firing, [power]);
});
