// What the fades of a reply being written cost: the mark that makes the sheet is put on once for the reply and not for each fade, and goes when the reply is written.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const STANDS = { dompurify: { __esModule: true, default: () => ({}) }, './useLongMarkdown': {}, './markdown-escape': {}, './i18n': { t: text => text }, './PathText': {},
  './reading-paths': { FILE_POSITION: /^$/ }, './markdown-diagram.ts': {}, './code-paint.ts': {}, './reply-lead.ts': {} };

// A reply in view whose sheet's fades are told of by hand, and every write of its mark.
function reply(t) {
  const marks = [], fades = [], observed = [], root = { dataset: { motion: 'smooth' } }, place = top => ({ getBoundingClientRect: () => ({ top, bottom: top + 50 }) });
  stubGlobals(t, { window: {}, document: { documentElement: root }, ResizeObserver: class { constructor(run) { this.run = run; } observe() { observed.push(this.run); } disconnect() {} } });
  const { fadeIn, dropVeil } = hookHarness('src/features/reading/Markdown.tsx', STANDS).load('src/features/reading/Markdown.tsx');
  const dataset = new Proxy({}, { set: (target, key, value) => { marks.push(`+${key}`); target[key] = value; return true; }, deleteProperty: (target, key) => { marks.push(`-${key}`); return delete target[key]; } });
  const box = { ...place(20), childElementCount: 3, children: [place(20), place(80), place(140)], dataset,
    closest: name => name === '.reading-view' ? {} : { getBoundingClientRect: () => ({ top: 0, bottom: 400 }) },
    animate: frames => { const fade = { frames, playState: 'running', cancel() { fade.playState = 'idle'; }, end() { fade.playState = 'finished'; fade.onfinish?.(); } }; fades.push(fade); return fade; } };
  return { box, root, marks, fades, dropVeil, grow: () => { fadeIn(box, 1); observed.splice(0).forEach(run => run()); } };
}

test('blocks that keep coming put the sheet’s mark on once; it goes when the reply is written, after the last fade', t => {
  const { box, marks, fades, dropVeil, grow } = reply(t);
  for (let index = 0; index < 5; index++) { grow(); if (index % 2) fades.at(-1).end(); }
  assert.deepEqual([marks, fades.length], [['+fresh'], 5], 'a fade that ends or gives way to the next changes no mark');
  assert.ok(fades.every(({ frames }) => frames.every(({ transform }) => transform === frames[0].transform)), 'opacity alone moves');
  dropVeil(box); assert.deepEqual(marks, ['+fresh'], 'the last fade is not cut off');
  fades.at(-1).end(); assert.deepEqual(marks, ['+fresh', '-fresh']);
});

test('a reply written with its fades over drops the mark at once; one that never faded, or with motion off, is not touched', t => {
  const { box, root, marks, fades, dropVeil, grow } = reply(t);
  dropVeil(box); assert.deepEqual(marks, []);
  root.dataset.motion = 'off'; grow(); assert.deepEqual([marks, fades], [[], []]);
  root.dataset.motion = 'smooth'; grow(); fades[0].end(); dropVeil(box);
  assert.deepEqual([marks, 'fresh' in box.dataset], [['+fresh', '-fresh'], false]);
  grow(); assert.equal(box.dataset.fresh, '', 'a reply that grows again fades again');
});
