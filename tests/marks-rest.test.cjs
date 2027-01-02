// The marks of work (the hammer, Codex's dot) move for two strikes of the hammer, then stand still for a moment in which nothing wakes.
// The spinner says "loading now": it never rests, and only while it turns does the timer go on through theirs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { markSeen, paceMarks, PACE_MS, MOVE_MS, REST_MS } = require('../src/shared/seen.ts');

// A page whose clock goes on with its timers; woken counts how often one of them ran.
function pageOf(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { now: 1000 }, marks = new Set(), timeline = {}, shown = [], woken = { times: 0 };
  const { setInterval: every, setTimeout: once } = globalThis, counted = run => () => { woken.times++; run(); };
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', timeline, getAnimations: () => shown,
    documentElement: { hasAttribute: name => marks.has(name), toggleAttribute: (name, on) => { if (on) marks.add(name); else marks.delete(name); } } });
  stubGlobals(t, { document, performance: { now: () => clock.now }, setInterval: (run, ms) => every(counted(run), ms), setTimeout: (run, ms) => once(counted(run), ms) },
    () => { markSeen(true); stop(); });
  const stop = paceMarks();
  const start = (animationName = 'activity-routing-strike') => {
    const mark = { animationName, playState: 'running', currentTime: 7, timeline, pause() { this.playState = 'paused'; } };
    shown.push(mark);
    document.dispatchEvent(Object.defineProperty(Object.assign(new Event('animationstart'), { animationName }), 'target', { value: { getAnimations: () => [mark] } }));
    return mark;
  };
  const wait = ms => { for (let left = ms; left > 0; left -= 20) { clock.now += 20; t.mock.timers.tick(20); } };
  return { start, wait, woken, clock };
}

test('the hammer and the dot move together for two strikes, rest at home without one wake, and move again', t => {
  const { start, wait, woken } = pageOf(t), all = [start(), start('reading-mark-pulse')], times = () => all.map(mark => mark.currentTime);
  wait(200); assert.deepEqual(times(), [200, 200]);
  wait(MOVE_MS - 200); assert.deepEqual(times(), Array(2).fill(MOVE_MS));
  assert.equal(woken.times, MOVE_MS / PACE_MS);
  wait(REST_MS - 20); assert.deepEqual([woken.times, times()], [MOVE_MS / PACE_MS, Array(2).fill(MOVE_MS)], 'still, and nothing woke');
  wait(20 + PACE_MS); assert.deepEqual(times(), Array(2).fill(PACE_MS));
});

test('a spinner that comes in the rest turns at once, a step every 40 ms on through turn and rest, while the others rest in step', t => {
  const { start, wait } = pageOf(t), others = [start(), start('reading-mark-pulse')], times = () => others.map(mark => mark.currentTime);
  wait(MOVE_MS + 480);
  const spinner = start('spinner-turn'), turned = [];
  assert.deepEqual([spinner.playState, spinner.currentTime], ['paused', 0]);
  const turn = ms => { for (let left = ms; left > 0; left -= PACE_MS) { wait(PACE_MS); turned.push(spinner.currentTime); } };
  turn(REST_MS - 500); assert.deepEqual(times(), [MOVE_MS, MOVE_MS], 'the spinner does not wake them');
  turn(PACE_MS); assert.deepEqual(times(), [PACE_MS, PACE_MS]);
  turn(MOVE_MS + REST_MS); assert.equal(times()[0], times()[1]);
  assert.deepEqual(turned, turned.map((_, at) => (at + 1) * PACE_MS), 'no stop, and no jump where a turn ends');
});

test('once the spinner is gone, the timer sleeps through what is left of the rest', t => {
  const { start, wait, woken } = pageOf(t), hammer = start(), spinner = start('spinner-turn');
  wait(MOVE_MS + 400); assert.deepEqual([hammer.currentTime, spinner.currentTime], [MOVE_MS, MOVE_MS + 400]);
  spinner.currentTime = null; wait(PACE_MS);
  const before = woken.times; wait(REST_MS - 400 - 2 * PACE_MS);
  assert.equal(woken.times, before);
  wait(3 * PACE_MS); assert.ok(hammer.currentTime > 0 && hammer.currentTime <= 2 * PACE_MS, 'and the hammer strikes again in its time');
});

test('a hammer that comes beside a spinner alone strikes at once', t => {
  const { start, wait } = pageOf(t); start('spinner-turn');
  wait(MOVE_MS + 400);
  const hammer = start(); wait(PACE_MS); assert.equal(hammer.currentTime, PACE_MS);
});

test('a mark that appears during the rest stands at home at once and moves with the others', t => {
  const { start, wait } = pageOf(t), first = start();
  wait(MOVE_MS + 500);
  const late = start(); assert.deepEqual([late.playState, late.currentTime], ['paused', 0]);
  wait(REST_MS - 520); assert.equal(late.currentTime, 0);
  wait(20 + PACE_MS); assert.deepEqual([first.currentTime, late.currentTime], [PACE_MS, PACE_MS]);
  wait(160); const joined = start(); wait(PACE_MS);
  assert.deepEqual([first, late, joined].map(mark => mark.currentTime), Array(3).fill(160 + 2 * PACE_MS), 'one that comes amid a movement is in it with the next step');
});

test('a mark that comes when the others have gone does not wait out their rest', t => {
  const { start, wait } = pageOf(t), gone = start();
  wait(MOVE_MS + 100); gone.currentTime = null;
  const next = start(); wait(PACE_MS);
  assert.deepEqual([gone.currentTime, next.currentTime], [null, PACE_MS]);
});

test('a timer that comes late or early still moves the marks by whole steps, and never past home', t => {
  const { start, wait, clock } = pageOf(t), hammer = start();
  clock.now += 7; wait(PACE_MS); assert.equal(hammer.currentTime, PACE_MS);
  clock.now += 90_000; wait(PACE_MS); assert.equal(hammer.currentTime, MOVE_MS);
});

test('the hammer ends the movement down and the dot at full light, as they began it; the spinner turns evenly', () => {
  const marks = { 'src/features/agents/activity-pane.css': ['.activity-routing-hammer', 2],
    'src/features/reading/reading.css': ['.reading-status.is-codex .reading-status-mark', 1] };
  for (const [file, [selector, times]] of Object.entries(marks)) {
    const [, duration, unit] = / ([\d.]+)(m?s) /.exec(readCss(file).rule(selector).animation);
    assert.equal(Math.round(duration * (unit === 's' ? 1000 : 1)) * times, MOVE_MS, selector);
  }
  assert.equal(readCss('src/shared/styles/styles.css').rule('.loading-spinner').animation, 'spinner-turn .85s linear infinite');
  assert.ok(REST_MS >= 1400 && REST_MS <= 1600);
});
