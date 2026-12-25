// What the window says when another model, thinking level or speed runs than the owner chose.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { applyEvents, emptyModel } = require('../src/features/native-session/native-model.ts');

const CHOSEN = { model: 'gemini-4-neon', effort: 'xhigh', fast: false }, NONE = { model: null, effort: null, fast: null };
let sequence = 0;
const event = (type, payload, extra) => ({ schemaVersion: 1, eventId: `e${++sequence}`, sequence, connectionEpoch: 'e', provider: 'codex', transport: 'codex-app-server', projectId: 'p',
  terminalId: 't1', runtimeSessionId: 'rs1', providerSessionId: null, runId: null, turnId: null, itemId: null, receivedAtMs: sequence, occurredAtMs: null, replay: false, type, payload, ...extra });
const report = (reason, runs, { declared = CHOSEN, observed = NONE, notice, ...extra } = {}) =>
  event('routing.updated', { declared, effective: { ...NONE, ...runs }, observed, reason, ...(notice && { notice }) }, extra);
const fold = (events, model = emptyModel()) => applyEvents(model, events, false).model;
const told = model => model.routingNotice?.text ?? null;

test('each difference is said by what was chosen and what runs, main’s sentence first; nothing is said of what nobody reported', () => {
  assert.equal(told(fold([report('model_mismatch', { model: 'gpt-6.2-sol' })])), '设置的是 gemini-4-neon，实际运行的是 gpt-6.2-sol。', 'the level nobody reported is not said');
  assert.equal(told(fold([report('effort_mismatch', { model: 'gemini-4-neon', effort: 'high' })])), '设置的是 gemini-4-neon · xhigh，实际运行的是 gemini-4-neon · high。');
  assert.equal(told(fold([report('model_mismatch', {}, { observed: { ...NONE, model: 'gpt-6.2-sol' }, notice: ' 主进程的话。 ' })])), '主进程的话。');
  assert.equal(told(fold([report('model_mismatch', {})])), null);
  assert.equal(fold([report('fast_mismatch', { fast: true })]).speedNotice.text, '设置的是 普通模式，实际运行的是 快速模式。');
});

test('one report of three differences keeps the speed and the route; the same said again is no news; a turn or an unknown keeps it, agreement or another choice ends it', () => {
  const runs = { model: 'gpt-6.2-sol', effort: 'high', fast: true }, all = () => ['fast_mismatch', 'effort_mismatch', 'model_mismatch'].map(reason => report(reason, runs));
  const first = fold(all()), again = fold([...all(), event('turn.started', {}), report(null, {})], first);
  assert.deepEqual([again.routingNotice, again.speedNotice], [first.routingNotice, first.speedNotice]);
  assert.equal(told(first), '设置的是 gemini-4-neon · xhigh，实际运行的是 gpt-6.2-sol · high。');
  const agreed = fold([report(null, CHOSEN)], first);
  assert.deepEqual([agreed.routingNotice, agreed.speedNotice], [null, null]);
  const anew = fold([report(null, {}, { declared: { model: 'gpt-6.2-sol', effort: 'high', fast: true } })], first);
  assert.deepEqual([anew.routingNotice, anew.speedNotice], [null, null], 'the owner chose what runs');
  assert.equal(told(fold([report('fast_mismatch', { ...CHOSEN, fast: true })], first)), null, 'the route agrees while the speed still differs');
  assert.notEqual(told(fold([report('model_mismatch', runs, { replay: true })])), null, 'a session taken back through a snapshot still says it');
});

test('main’s sentences read in English', () => {
  const { applyLanguage, t } = require('./helpers/hook-harness.cjs').rendererLoader()('src/shared/i18n.ts');
  applyLanguage('en');
  assert.equal(t(told(fold([report('model_mismatch', { model: 'gpt-6.2-sol' })]))), 'Set to gemini-4-neon, but gpt-6.2-sol is running.');
});
