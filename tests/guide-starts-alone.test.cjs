// The window with what is new confirms itself when nobody touches the app for half a minute.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const FILE = 'src/features/guide/StartsAlone.tsx';
const i18n = { t: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]) };

function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_700_000_000_000 });
  const heard = new Map();
  let starts = 0;
  stubGlobals(t, { window: { addEventListener: (type, hear) => heard.set(type, hear), removeEventListener: type => heard.delete(type) } });
  const view = hookHarness(FILE, { './i18n': i18n });
  const onStart = () => { starts++; };
  const words = () => view.render('StartsAlone', { onStart }).result.props.children;
  // One second at a time, each drawn: every drawing sets the timer of the next.
  const pass = seconds => { for (let n = 0; n < seconds; n++) { words(); t.mock.timers.tick(1000); } return words(); };
  return { view, heard, words, pass, starts: () => starts };
}

test('it counts down half a minute and then starts, once', t => {
  const s = setup(t);
  assert.equal(s.words(), '30 秒后自动开始使用');
  assert.equal(s.pass(29), '1 秒后自动开始使用');
  assert.equal(s.starts(), 0);
  s.pass(1);
  assert.equal(s.starts(), 1);
  s.pass(5);
  assert.equal(s.starts(), 1);
  s.view.dispose();
});

test('a key, a press, the wheel or a real move of the mouse starts the half minute again; a page that moves under a still mouse does not', t => {
  const s = setup(t);
  for (const [type, event] of [['keydown', {}], ['pointerdown', {}], ['wheel', {}], ['pointermove', { movementX: 0, movementY: 2 }]]) {
    assert.equal(s.pass(20), '10 秒后自动开始使用');
    s.heard.get(type)({ type, ...event });
    assert.equal(s.words(), '30 秒后自动开始使用', type);
  }
  s.pass(20);
  s.heard.get('pointermove')({ type: 'pointermove', movementX: 0, movementY: 0 });
  assert.equal(s.words(), '10 秒后自动开始使用');
  s.view.dispose();
  assert.equal(s.heard.size, 0, 'a closed window hears nothing');
  t.mock.timers.tick(60_000);
  assert.equal(s.starts(), 0, 'and starts nothing');
});
