// The answers a question offers (src/features/owner-questions/QuestionOptions.tsx): a button each, sent once, from the list and the conversation alike.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { answering, answerOnce, followAnswering } = require('../src/features/owner-questions/answering.ts');

const words = { t: text => text };
const settle = async () => { for (let round = 0; round < 20; round++) await Promise.resolve(); };
let asked = 0;
function offering(t, answer, options = ['Keep it', 'Drop it']) {
  stubGlobals(t, { window: { agentrix: { ownerQuestions: { answer } } } });
  const id = `offer${++asked}`, errors = [];
  const place = () => {
    const view = hookHarness('src/features/owner-questions/QuestionOptions.tsx', { './i18n': words });
    t.after(() => view.dispose());
    return () => elements(view.render('QuestionOptions', { question: { id, options }, onError: message => errors.push(message) }).result ?? []);
  };
  const buttons = draw => draw().filter(({ type }) => type === 'button');
  return { id, errors, place, buttons };
}

test('each option is a button, the first alone marked as recommended; without options nothing stands there', t => {
  const card = offering(t, async () => ({ ok: true, value: null })), draw = card.place();
  assert.equal(card.buttons(draw).length, 2);
  assert.deepEqual(card.buttons(draw).map(button => elements(button).some(({ props }) => props.children === '推荐')), [true, false]);
  assert.deepEqual(offering(t, null, []).place()(), []);
});

test('one click sends the words of its option; a second one, there or in the other place, sends nothing', async t => {
  const sent = [], card = offering(t, (...args) => { sent.push(args); return new Promise(() => {}); }), list = card.place(), talk = card.place();
  card.buttons(list)[1].props.onClick(); card.buttons(list)[1].props.onClick(); card.buttons(talk)[0].props.onClick();
  await settle();
  assert.deepEqual(sent, [[card.id, 'Drop it']]);
  assert.deepEqual(card.buttons(list).map(({ props }) => [props['aria-disabled'], props['aria-pressed']]), [[true, undefined], [true, true]]);
  assert.equal(card.buttons(talk)[0].props['aria-disabled'], true);
  assert.equal(await answerOnce(card.id, () => assert.fail('the field sends beside it')), undefined);
});

test('a refused answer says why and can go again', async t => {
  const results = [async () => ({ ok: false, error: 'No lead runs.' }), async () => { throw new Error('No answer'); }], card = offering(t, () => results.shift()()), draw = card.place();
  for (const reason of ['No lead runs.', 'No answer']) {
    card.buttons(draw)[0].props.onClick(); await settle();
    assert.equal(card.errors.at(-1), reason);
    assert.equal(card.buttons(draw)[0].props['aria-disabled'], undefined);
  }
});

test('a taken question stays shut while it still stands somewhere, and is open again if main lists it anew', async () => {
  const leaveList = followAnswering('taken', () => {}), leaveTalk = followAnswering('taken', () => {});
  await answerOnce('taken', async () => ({ ok: true }));
  leaveList();
  assert.equal(answering('taken'), true);
  leaveTalk();
  assert.equal(answering('taken'), false);
});
