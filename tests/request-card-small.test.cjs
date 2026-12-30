// A question in a low project card (the overview with 4 or 9 projects): its words stay in sight over the buttons while the options scroll under them.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const css = readCss('src/features/native-session/native-request.css');
const LOW = '@container project-slot (max-height: 420px)';
const low = selector => css.rule(selector, LOW) ?? {};

test('in a low card the question stands pinned over its own options, on the card’s ground and above the conversation’s top fade', () => {
  const title = low('.native-request .native-ask > legend');
  assert.partialDeepStrictEqual(title, { position: 'sticky', top: '-14px', 'z-index': '2', background: 'var(--bg-input)' });
  assert.equal(low('.native-request .native-ask').display, undefined, 'each question pins its own words, so its box stays one');
});

test('a long question scrolls by itself and leaves room for the buttons; what the keyboard reaches stops clear of it', () => {
  assert.partialDeepStrictEqual(low('.native-request .native-ask'), { '--ask-title': 'max(24px, min(100cqh - 163px, 40cqh))' });
  assert.partialDeepStrictEqual(low('.native-request .native-ask > legend'), { 'max-height': 'var(--ask-title)', overflow: 'auto' });
  assert.equal(low('.native-request .native-ask :is(.reading-question-option, .reading-question-input input)')['scroll-margin-top'], 'var(--ask-title)');
  const inHand = low('.native-request .native-ask :is(.reading-question-option:focus-visible, .reading-question-input:focus-within)');
  assert.ok(Number(inHand['z-index']) > Number(low('.native-request .native-ask > legend')['z-index']), 'the control in hand is never under the pinned words');
});

test('an option’s description leaves the picture and keeps its place in the option’s name', () => {
  const words = low('.native-request .native-ask .reading-choice-label small');
  assert.partialDeepStrictEqual(words, { position: 'absolute', 'clip-path': 'inset(50%)' });
  assert.equal(words.display, undefined);
});

test('the large view and the approval requests keep their look: every pinned part is a question’s, in a low card only', () => {
  const pinned = css.declarations.filter(({ property, value }) => property === 'position' && value === 'sticky');
  assert.ok(pinned.length);
  for (const { context } of pinned) assert.deepEqual(context, [LOW]);
  for (const { selector } of css.blocks.filter(({ context }) => context.includes(LOW))) assert.match(selector, /\.native-ask|\.is-question/);
});
