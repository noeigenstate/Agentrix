// How a card of the left column shows what is long: a cut command says that more follows, and a question's words stand close under its first sentence.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const column = readCss('src/features/owner-questions/owner-questions.css'), request = readCss('src/features/native-session/native-request.css');

test('a request cut in its card says so over its last line until its end is reached, with the mark of the overview’s card', () => {
  assertRule(column, '.owner-question .native-request .native-told', { 'container-type': 'scroll-state' });
  const more = column.rule('.owner-question .native-request .native-more', '@container scroll-state(scrollable: bottom)');
  assert.deepEqual(more, { display: 'block', order: '1', position: 'sticky', bottom: '0' });
  assertRule(request, '.native-request .native-more', { display: 'none', height: '20px', margin: '-20px 0 0', 'align-self': 'flex-end', background: 'var(--bg-selected)' }, 'one look for both');
});

test('the words of a question stand 8px under its first sentence: the space between two messages does not come on top', () => {
  assertRule(column, '.owner-question .owner-question-text', { display: 'block' });
  assertRule(column, '.owner-question-lead + *', { 'margin-top': 'var(--space-2)' });
});
