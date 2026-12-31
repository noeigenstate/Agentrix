// A working member's hammer moves for as long as the member works, so it must cost the page's main thread nothing: Chromium leaves a transform on an HTML
// element to its compositor (an SVG one never), and draws it only as often as its steps change when every keyframe steps.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { PACED, PACE_MS } = require('../src/shared/seen.ts');

const css = readCss('src/features/agents/activity-pane.css');
const strike = css.blocks.filter(({ context }) => context.at(-1) === '@keyframes activity-routing-strike');

test('no timer moves the working hammer: the compositor does, in steps of 40 ms', () => {
  assert.ok(!PACED.includes('activity-routing-strike'), 'the page’s timer leaves it alone');
  const [name, duration, timing, count] = css.rule('.activity-routing-hammer').animation.split(' ');
  assert.deepEqual([name, timing, count], ['activity-routing-strike', 'step-end', 'infinite']);
  assert.ok(parseFloat(duration) >= 6000, 'React listens for animationiteration, so the page wakes at the end of every cycle: a long one, not one a strike');
  for (const { selector, properties } of strike) {
    assert.deepEqual(Object.keys(properties), ['transform'], `${selector} moves by its transform alone and keeps the steps`);
    for (const at of selector.split(', ')) {
      const step = parseFloat(at) / 100 * parseFloat(duration) / PACE_MS;
      assert.ok(Math.abs(step - Math.round(step)) < .001, `${at} is a whole number of steps`);
    }
  }
});

test('the hammer strikes as it did every 600 ms: up to 24 degrees back at 200, down to 16 at 320, held to 440, then home', () => {
  const angles = new Map(strike.flatMap(({ selector, properties }) =>
    selector.split(', ').map(at => [Math.round(parseFloat(at) * 60), parseFloat(properties.transform.slice('rotate('.length))])));
  const one = { 0: 0, 40: -1.8, 80: -7.2, 120: -14.9, 160: -21.2, 200: -23.9, 240: -16.8, 280: 7.8, 320: 16, 480: 13.3, 520: 7.3, 560: 1.9 };
  const ten = Array.from({ length: 10 }, (_, strike) => Object.entries(one).map(([at, angle]) => [strike * 600 + Number(at), angle])).flat();
  assert.deepEqual([...angles].sort(([a], [b]) => a - b), [...ten, [6000, 0]]);
});
