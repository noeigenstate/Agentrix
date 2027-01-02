// Rules of section 3 where two of them meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlarms } from '../src/services/alarms.js';

const code = (wanted) => (error) => error.code === wanted;
const RULE = { id: 'heat', at: 0, sensor: 'hall', side: 'above', limit: 80, clear: 70, hold: 60, ease: 30 };

function watch(more = {}, options = {}) {
  const alarms = createAlarms(options);
  alarms.addRule({ ...RULE, ...more });
  const read = (at, value) => moves(alarms.read({ sensor: 'hall', at, value }));
  return { alarms, read };
}
const moves = ({ events }) => events.map(({ at, from, to, loud }) => `${at} ${from} ${to}${loud ? ' loud' : ''}`);

test('3.2 3.3 3.5 a deadline comes before the reading of the same moment, and a middle reading ends the wait', () => {
  const { read } = watch();
  assert.deepEqual([read(0, 80), read(10, 81), read(20, 75), read(30, 90)], [[], ['10 calm pending'], ['20 pending calm'], ['30 calm pending']]);
  assert.deepEqual(read(90, 70), ['90 pending firing loud', '90 firing easing']);
  assert.deepEqual(read(100, 71), ['100 easing firing']);
});

test('3.5 3.6 3.8 silence wins a tie and keeps the episode going', () => {
  const { alarms, read } = watch({ quiet: 60, ease: 0 });
  read(0, 90);
  assert.deepEqual(moves(alarms.tick({ at: 60 })), ['60 pending silent']);
  assert.deepEqual(read(70, 90), ['70 silent pending']);
  assert.deepEqual([read(100, 90), read(130, 90)], [[], ['130 pending firing loud']]);
  assert.deepEqual(read(200, 75), ['190 firing silent', '200 silent firing']);
  assert.deepEqual(read(300, 0), ['260 firing silent', '300 silent calm loud']);
  assert.deepEqual(alarms.burned({ id: 'heat', from: 140, to: 300 }), { seconds: 160, longest: 160, times: 0 });
});

test('3.9 flapping and muted starts are quiet, and so are their ends', () => {
  const { alarms, read } = watch({ hold: 0, ease: 0 }, { flap: { count: 1, within: 100 } });
  assert.deepEqual([read(0, 90), read(10, 0)], [['0 calm firing loud'], ['10 firing calm loud']]);
  assert.deepEqual([read(99, 90), read(100, 0)], [['99 calm firing'], ['100 firing calm']]);
  assert.equal(alarms.rule({ id: 'heat' }).flapping, false);
  alarms.mute({ id: 'heat', at: 200, until: 300 });
  assert.deepEqual([read(299, 90), read(300, 0), read(400, 90)], [['299 calm firing'], ['300 firing calm'], ['400 calm firing loud']]);
});

test('3.10 new waits count from the old start, and a refusal leaves the clock', () => {
  const { alarms, read } = watch();
  read(10, 90);
  assert.throws(() => alarms.changeRule({ id: 'heat', at: 500, clear: 81 }), code('CONFLICT'));
  assert.equal(alarms.rule({ id: 'heat' }).state, 'pending');
  assert.deepEqual(moves(alarms.changeRule({ id: 'heat', at: 50, hold: 20 })), ['50 pending firing loud']);
  assert.deepEqual(moves(alarms.removeRule({ id: 'heat', at: 60 })), ['60 firing removed loud']);
});

test('3.13 the timeline leaves out states without length', () => {
  const { alarms, read } = watch({ hold: 0, ease: 0 });
  read(10, 90);
  read(10, 0);
  read(20, 90);
  alarms.tick({ at: 30 });
  assert.deepEqual(alarms.timeline({ id: 'heat', from: 5, to: 30 }), [{ start: 5, end: 20, state: 'calm' }, { start: 20, end: 30, state: 'firing' }]);
  assert.throws(() => alarms.timeline({ id: 'heat', from: 5, to: 31 }), code('CONFLICT'));
});
