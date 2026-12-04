const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fastTiers, fastValue, fastWord, isFast } = require('../src/shared/fast-mode.ts');
const { leadSteps } = require('../src/features/terminal/lead-steps.ts');

// The seat's fast setting is off, fast or ultrafast; only a model row with ultrafast: true offers the third.
const words = text => ({ 快速: 'Fast', 极速: 'Ultrafast', 普通: 'Standard' })[text] ?? text;

test('a fast setting reads as one of off, fast and ultrafast, each with its own word', () => {
  assert.deepEqual([undefined, null, false, true, 'ultrafast'].map(fastValue), [false, false, false, true, 'ultrafast']);
  assert.deepEqual([false, true, 'ultrafast'].map(isFast), [false, true, true]);
  assert.deepEqual([false, true, 'ultrafast'].map(fast => fastWord(fast, words)), ['', 'Fast', 'Ultrafast']);
  assert.equal(fastWord(false, words, words('普通')), 'Standard', 'off says its word only where the caller shows off');
});

test('a seat shows the third choice only for a row with ultrafast: true', () => {
  const ultra = { fast: true, ultrafast: true }, fast = { fast: true }, none = { fast: false };
  assert.deepEqual([ultra, fast, none, undefined].map(fastTiers), [[false, true, 'ultrafast'], [false, true], [false], [false]]);
});

test('every choice a seat shows is one main keeps as chosen, under the one shared rule', async () => {
  const { resolveSeatFast } = await import('../electron/features/routing/seat-rules.mjs');
  for (const row of [{ fast: true, ultrafast: true }, { fast: true }, { fast: false }, { fast: false, ultrafast: true }]) {
    const shown = fastTiers(row);
    assert.deepEqual([false, true, 'ultrafast'].filter(tier => resolveSeatFast(tier, row) === tier), shown, JSON.stringify(row));
  }
});

test('a terminal lead on an ultrafast seat asks for fast on, never off', () => {
  const seat = { model: 'gpt-6.2-sol', effort: 'high', fast: 'ultrafast' };
  const running = fast => ({ model: 'gpt-6.2-sol', effort: 'high', fast, ultracode: false });
  assert.deepEqual(leadSteps(seat, running(true)), [], 'fast already on matches');
  assert.deepEqual(leadSteps(seat, running('ultrafast')), []);
  assert.deepEqual(leadSteps(seat, running(false)), [{ kind: 'fast', target: true, model: 'gpt-6.2-sol' }]);
  assert.deepEqual(leadSteps({ ...seat, fast: false }, running('ultrafast')), [{ kind: 'fast', target: false, model: 'gpt-6.2-sol' }]);
});
