// A request in a low project card (the overview with 4 or 9 projects): a question's words stay in sight over the buttons while the options scroll under them,
// and an approval shows the start of its command with the buttons, and says when there is more.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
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

const approval = selector => low(`.native-request.is-approval ${selector}`);

test('an approval’s text takes what the low card has left beside the buttons, title and all, and stands above the conversation’s top fade', () => {
  assert.partialDeepStrictEqual(approval('.native-told'), { '--told-rest': '206px', 'max-height': 'max(38px, 100cqh - var(--told-rest))', position: 'relative', 'z-index': '2' });
  assert.equal(approval('.native-asker ~ .native-told')['--told-rest'], '230px', 'the helper’s name takes its line from the text, not from the title');
  assert.partialDeepStrictEqual(approval('.reading-choice-who'), { position: 'absolute', 'clip-path': 'inset(50%)' }, 'the title has the line, who asks is still heard');
  const least = css.rule('.native-request.is-approval :is(.native-told, .native-asker ~ .native-told)', '@container project-slot (max-height: 244px)');
  assert.equal(least['--told-rest'], '166px', 'where not all fits the title gives way to the start of the command');
});

test('a command comes before what is stated about it, in one scroller with it; a file change keeps its order', () => {
  assert.equal(low('.native-request.is-command .native-told > .native-preview').order, '-1');
  assert.partialDeepStrictEqual(low('.native-request.is-command .native-stated:not(:last-child)'), { flex: 'none', height: 'auto' });
});

test('what is cut below says so, over the text and only while there is more', () => {
  assert.equal(css.rule('.native-request .native-more').display, 'none');
  const more = css.rule('.native-request.is-approval .native-more', LOW, '@container scroll-state(scrollable: bottom)');
  assert.partialDeepStrictEqual(more, { display: 'block', order: '1', position: 'sticky', bottom: '0', 'pointer-events': 'none' });
  assert.equal(approval('.native-told')['container-type'], 'scroll-state');
});

test('only an approval is marked as one, and only a command as a command', t => {
  const drawn = request => {
    const harness = hookHarness('src/features/native-session/NativeRequestCard.tsx', { '@phosphor-icons/react': { Check: () => null },
      './i18n': { t: text => text }, './feed-parts': { Markdown: () => null } });
    t.after(() => harness.dispose());
    const deep = tree => elements(tree).flatMap(node => typeof node.type === 'function' ? deep(node.type(node.props)) : [node]);
    return deep(harness.render('NativeRequestCard', { request: { id: 'r1', title: '', preview: 'npm test', questions: [], ...request }, terminalId: 't1', sessionId: 'rs1' }).result);
  };
  const marks = request => drawn(request)[0].props.className.split(' ').filter(name => name.startsWith('is-'));
  const questions = [{ id: 'q', question: 'Q' }];
  assert.deepEqual(marks({ kind: 'command' }), ['is-approval', 'is-command']);
  for (const kind of ['file-change', 'plan', 'permissions', 'tool']) assert.deepEqual(marks({ kind }), ['is-approval'], kind);
  for (const kind of ['question', 'elicitation']) assert.deepEqual(marks({ kind, questions }), ['is-question'], kind);
  assert.deepEqual(marks({ kind: 'elicitation', link: 'https://e.com' }), []);
  assert.equal(drawn({ kind: 'command' }).find(node => node.props.className === 'native-more').props['aria-hidden'], true);
});

test('the large view keeps its look: what is pinned or re-ordered is in a low card only', () => {
  const placed = css.declarations.filter(({ property, value }) => property === 'position' && value === 'sticky' || property === 'order');
  assert.ok(placed.length);
  for (const { context } of placed) assert.equal(context[0], LOW);
  for (const { selector } of css.blocks.filter(({ context }) => context.length)) assert.match(selector, /\.native-ask|\.is-question|\.is-approval|\.is-command/);
});
