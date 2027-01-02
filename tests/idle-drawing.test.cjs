// The marks that move as long as an agent works (the spinner, Codex's working dot, the hammer) are moved by one timer, not drawn anew with every refresh of the screen.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { markSeen, paceMarks, PACED, PACE_MS } = require('../src/shared/seen.ts');

function pageOf(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { now: 1000 }, marks = new Set(), timeline = {}, shown = [], timers = new Set();
  const { setInterval: set, clearInterval: clear } = globalThis;
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', timeline, getAnimations: () => shown,
    documentElement: { hasAttribute: name => marks.has(name), toggleAttribute: (name, on) => { if (on) marks.add(name); else marks.delete(name); } } });
  stubGlobals(t, { document, performance: { now: () => clock.now }, setInterval: (run, ms) => { const id = set(run, ms); timers.add(id); return id; },
    clearInterval: id => { timers.delete(id); clear(id); } }, () => markSeen(true));
  const start = (animationName, more = {}) => {
    const animation = Object.defineProperties({ animationName, playState: 'running', currentTime: 10, timeline, pause() { this.playState = 'paused'; } },
      Object.getOwnPropertyDescriptors(more));
    shown.push(animation);
    const event = Object.assign(new Event('animationstart'), { animationName });
    Object.defineProperty(event, 'target', { value: { getAnimations: () => [animation] } });
    document.dispatchEvent(event);
    return animation;
  };
  const wait = ms => { clock.now += ms; t.mock.timers.tick(ms); };
  return { start, wait, timers };
}

test('a turning mark is taken off the screen’s refresh and moved by a timer from its beginning; all share one timer, gone with the last', t => {
  const { start, wait, timers } = pageOf(t), stop = paceMarks();
  assert.equal(timers.size, 0, 'nothing turns: no timer');
  const spinner = start('spinner-turn'), dot = start('reading-mark-pulse'), hammer = start('activity-routing-strike'), entrance = start('dropdown-in');
  assert.deepEqual([spinner, dot, hammer, entrance].map(mark => mark.playState), ['paused', 'paused', 'paused', 'running']);
  assert.equal(timers.size, 1);
  wait(PACE_MS);
  assert.deepEqual([spinner, dot, hammer, entrance].map(mark => mark.currentTime), [PACE_MS, PACE_MS, PACE_MS, 10]);
  hammer.currentTime = spinner.currentTime = null; wait(PACE_MS);
  assert.deepEqual([spinner.currentTime, dot.currentTime, timers.size], [null, 2 * PACE_MS, 1], 'one taken off the page is let go');
  dot.currentTime = null; wait(PACE_MS);
  assert.equal(timers.size, 0);
  start('spinner-turn'); assert.equal(timers.size, 1); stop();
  assert.equal(timers.size, 0);
  assert.equal(start('spinner-turn').playState, 'running', 'stopped, it takes no more');
});

// The browser styles the page anew to answer playState: six hammers that were asked for it after each move cost six of it a step.
test('six hammers at work cost one styling of the page a step: none is asked for its state', t => {
  const { start, wait } = pageOf(t), stop = paceMarks();
  let asked = 0;
  const hammers = Array.from({ length: 6 }, () => start('activity-routing-strike', { pause() {}, get playState() { asked++; return 'paused'; } }));
  asked = 0; wait(PACE_MS);
  assert.deepEqual([asked, hammers.map(({ currentTime }) => currentTime)], [0, Array(6).fill(PACE_MS)]);
  stop();
});

test('a window nobody sees holds no timer; seen again, the marks move from their beginning', t => {
  const { start, wait, timers } = pageOf(t), stop = paceMarks();
  const spinner = start('spinner-turn'); wait(5 * PACE_MS);
  markSeen(false); assert.equal(timers.size, 0);
  start('reading-mark-pulse'); assert.equal(timers.size, 0, 'one that starts meanwhile waits too');
  wait(5000); markSeen(true);
  assert.deepEqual([spinner.currentTime, timers.size], [0, 1], 'no frame shows it halfway');
  wait(PACE_MS); assert.equal(spinner.currentTime, PACE_MS);
  stop();
});

test('the paced marks are the endless animations of these names', () => {
  const rules = ['src/shared/styles/styles.css', 'src/features/reading/reading.css', 'src/features/agents/activity-pane.css'].flatMap(file => readCss(file).blocks);
  const endless = rules.map(({ properties }) => properties.animation ?? '').filter(value => value.includes('infinite'));
  for (const name of PACED) assert.ok(endless.some(value => value.startsWith(`${name} `)), name);
});
