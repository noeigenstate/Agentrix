import test from 'node:test';
import assert from 'node:assert/strict';
import { createAlarms } from '../src/services/alarms.js';

const RULE = { id: 'heat', at: 0, sensor: 'hall', side: 'above', limit: 80, clear: 70, hold: 60, ease: 30 };
const code = (wanted) => (error) => error.code === wanted;

function watch(more = {}, options = {}) {
  const alarms = createAlarms(options);
  alarms.addRule({ ...RULE, ...more });
  return alarms;
}
const moves = ({ events }) => events.map(({ at, from, to }) => `${at} ${from} ${to}`);

test('an alarm fires once the value was bad long enough', () => {
  const alarms = watch();
  assert.deepEqual(moves(alarms.read({ sensor: 'hall', at: 100, value: 90 })), ['100 calm pending']);
  assert.deepEqual(alarms.tick({ at: 200 }), { events: [{ seq: 2, at: 160, id: 'heat', from: 'pending', to: 'firing', value: 90, loud: true }] });
});

test('it ends once the value was good long enough', () => {
  const alarms = watch({ hold: 0 });
  alarms.read({ sensor: 'hall', at: 10, value: 90 });
  assert.deepEqual(moves(alarms.read({ sensor: 'hall', at: 20, value: 65 })), ['20 firing easing']);
  assert.deepEqual(moves(alarms.tick({ at: 60 })), ['50 easing calm']);
  assert.deepEqual(alarms.burned({ id: 'heat', from: 0, to: 60 }), { seconds: 40, longest: 40, times: 1 });
});

test('a sensor that says nothing makes the rule silent', () => {
  const alarms = watch({ quiet: 300 });
  assert.deepEqual(moves(alarms.tick({ at: 300 })), ['300 calm silent']);
  assert.equal(alarms.rule({ id: 'heat' }).state, 'silent');
});

test('a muted rule stays quiet', () => {
  const alarms = watch({ hold: 0 });
  alarms.mute({ id: 'heat', at: 5, until: 100 });
  assert.equal(alarms.read({ sensor: 'hall', at: 10, value: 90 }).events[0].loud, false);
});

test('the board sums up its rules', () => {
  const alarms = watch({ hold: 0, severity: 4 });
  alarms.read({ sensor: 'hall', at: 10, value: 90 });
  assert.deepEqual(alarms.summary(), { calm: 0, pending: 0, firing: 1, easing: 0, silent: 0, burning: 1, worst: 4 });
  assert.throws(() => alarms.tick({ at: 9 }), code('LATE'));
  assert.throws(() => alarms.rule({ id: 'cold' }), code('NOT_FOUND'));
});
