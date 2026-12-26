// Unread cards glow in step, whenever each finished: drawn in the same frames, eight cost little more than one.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { markSeen, paceMarks, PACED, PACE_MS } = require('../src/shared/seen.ts');

// A page whose animations follow the browser: the unseen mark pauses them, and off again they run from a start time of their own.
function pageOf(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const clock = { now: 1000 }, marks = new Set(), timeline = {}, shown = [];
  const toggleAttribute = (name, on) => {
    if (on) marks.add(name); else marks.delete(name);
    for (const animation of shown) Object.assign(animation, on ? { playState: 'paused' } : { playState: 'running', startTime: clock.now + 4 - animation.currentTime });
  };
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', timeline, getAnimations: () => shown,
    documentElement: { hasAttribute: name => marks.has(name), toggleAttribute } });
  stubGlobals(t, { document, performance: { now: () => clock.now }, getComputedStyle: () => ({ opacity: '0.8' }) }, () => { markSeen(true); stop(); });
  const stop = paceMarks();
  const start = animationName => {
    const animation = { animationName, playState: marks.has('data-unseen') ? 'paused' : 'running', startTime: clock.now, currentTime: 0, timeline, pause() { this.playState = 'paused'; } };
    const fades = [], target = { getAnimations: () => [animation], animate: (...fade) => fades.push(fade) };
    shown.push(animation);
    document.dispatchEvent(Object.defineProperty(Object.assign(new Event('animationstart'), { animationName }), 'target', { value: target }));
    return { animation, fades };
  };
  return { start, wait: ms => { clock.now += ms; t.mock.timers.tick(ms); } };
}

test('cards that finish at different times breathe from one start time; another animation keeps its own', t => {
  const { start, wait } = pageOf(t), first = start('signal-breathe');
  wait(700);
  const second = start('signal-breathe'), entrance = start('dropdown-in');
  assert.deepEqual([first, second, entrance].map(({ animation }) => animation.startTime), [0, 0, 1700]);
  assert.deepEqual([first, second].map(({ animation }) => animation.playState), ['running', 'running'], 'the breath stays the browser’s to move');
});

test('a glow that begins in the middle of the breath rises to it from the breath’s own lowest light', t => {
  const { start } = pageOf(t), { fades } = start('signal-breathe');
  const [, lowest] = /0%, 100%\s*\{\s*opacity:\s*([\d.]+)/.exec(require('node:fs').readFileSync(require.resolve('../src/features/workspace/workspace.css'), 'utf8'));
  assert.equal(fades.length, 1);
  assert.deepEqual(fades[0][0], [{ filter: `opacity(${lowest / .8})` }, { filter: 'opacity(1)' }], 'a filter: a second animation of the opacity would keep the main thread busy');
  assert.deepEqual(start('dropdown-in').fades, []);
});

test('after the window was away the cards are in step again, with one that finished meanwhile and one that comes later', t => {
  const { start, wait } = pageOf(t), before = start('signal-breathe');
  wait(300); markSeen(false); wait(5000);
  const meanwhile = start('signal-breathe');
  assert.equal(meanwhile.animation.playState, 'paused', 'nothing moves unseen');
  assert.deepEqual(meanwhile.fades, []);
  markSeen(true); wait(50);
  assert.deepEqual([before, meanwhile, start('signal-breathe')].map(({ animation }) => animation.startTime), [0, 0, 0]);
});

test('Codex’s working dot pulses without end and moves with the paced marks', t => {
  const { animation } = readCss('src/features/reading/reading.css').rule('.reading-status.is-codex .reading-status-mark');
  assert.match(animation, /^reading-mark-pulse .*infinite$/);
  assert.ok(PACED.includes('reading-mark-pulse'));
  const { start, wait } = pageOf(t), dot = start('reading-mark-pulse').animation;
  wait(PACE_MS);
  assert.deepEqual([dot.playState, dot.currentTime], ['paused', PACE_MS]);
});
