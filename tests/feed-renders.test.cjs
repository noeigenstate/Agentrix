const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss } = require('./helpers/css-rules.cjs');

const MEMO = Symbol.for('react.memo'), CONTEXT = Symbol.for('react.context');
const none = () => null;
const TimelineStep = function TimelineStep() { return null; };
const entry = (id, role, at, patch = {}) => ({ id, role, at, text: `${role} ${id}`, ...patch });
// A conversation of `rounds` rounds: your message, then the agent's reply.
const conversation = rounds => Array.from({ length: rounds }, (_, index) => [entry(`u${index}`, 'user', index * 10), entry(`a${index}`, 'assistant', index * 10 + 1)]).flat();
const team = { names: new Map(), conductor: false, lead: null };
const reader = patch => ({ start: 0, status: null, running: false, beforeResult: null, afterResult: null, quote: { disabled: null, pick() {} }, ...patch });

// The feed on its real grouping, with everything it draws stood in; decorations() is what the reader around it provides.
function feedHarness(t, decorations, column = { current: null }) {
  const view = conversationView({
    './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'),
    './result-round': { latestResult: none, writtenBy: () => [], unconfirmed: () => false, failureReason: () => '', roundStartAt: none },
    './reply-links.ts': { generatedCopies: () => new Map(), replyLinkPath: async () => null, openReplyLink() {} },
    './useReadingPaths': { useReadingPaths: () => ({ ref: column }) }, './ReplyQuote': { quotedAsks: () => [], ReplyQuote: none },
    './Timeline': { TimelineStep, AgentTurnItem: none, AgentMark: none, stepTime: () => '' },
    './ResultCard': { RunningStatus: none, StepState: none, groupSummary: () => '', ImageProgress: none },
    './FileCards': { FileCards: none, previewable: () => false },
    // The team as its store gives it: one object until it changes.
    './useSeatNames.ts': { useSeatNames: () => team.names, useTeam: () => team },
  }, { useContext: () => decorations() });
  t.after(() => view.dispose());
  return props => view.render('ConversationFeed', { agent: 'claude', projectId: 'p', live: true, onError() {}, ...props }).result;
}

// The steps the feed draws, by key: before the change each turn was a plain step drawn with the feed, now a memoised one.
const stepsOf = tree => new Map(elements(tree).filter(node => node.key != null && (node.type === TimelineStep || node.type?.$$typeof === MEMO))
  .map(node => [node.key.replace(/^.*\$/, ''), node]));
const shallow = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => Object.is(a[key], b[key]));
// React's rule: a step is drawn again unless it is memoised and its comparison (by default every prop by identity) finds the props the same.
function redrawn(before, after) {
  const old = stepsOf(before), next = stepsOf(after);
  return [...old.keys()].filter(key => next.has(key)).filter(key => {
    const a = old.get(key), b = next.get(key);
    return a.type !== b.type || a.type?.$$typeof !== MEMO || !(a.type.compare ?? shallow)(a.props, b.props);
  });
}
const quoteOf = tree => elements(tree).find(node => node.type?.$$typeof === CONTEXT)?.props.value;

test('with 100 rounds drawn, a new round redraws only the two turns that stop being the newest; the rest are drawn 0 times', t => {
  let decorations = reader();
  const draw = feedHarness(t, () => decorations), entries = conversation(100);
  const before = draw({ entries });
  assert.equal(stepsOf(before).size, 200);
  const after = draw({ entries: [...entries, entry('u100', 'user', 2000)] });
  assert.equal(stepsOf(after).size, 201);
  assert.deepEqual(redrawn(before, after).sort(), ['a99', 'u99'], 'only the previous round, which now speaks more quietly');
});

test('a new working line, or the reader’s new decorations object with the same content, redraws no finished round and keeps the quote action', t => {
  let decorations = reader();
  const draw = feedHarness(t, () => decorations), entries = conversation(100);
  const first = draw({ entries });
  decorations = reader({ status: 'Thinking…', running: true });
  const working = draw({ entries });
  assert.deepEqual(redrawn(first, working), ['a99'], 'the working line belongs to the newest turn alone');
  decorations = reader({ status: 'Thinking…', running: true });
  const again = draw({ entries, onError() {} });
  assert.deepEqual(redrawn(working, again).filter(key => key !== 'a99'), [], 'the same words in new objects, with a new error handler, redraw no earlier turn');
  assert.ok(quoteOf(again), 'the messages are offered 引用');
  assert.equal(quoteOf(again), quoteOf(first), 'the quote action keeps its identity, so no message redraws for it');
  decorations = reader({ quote: { disabled: 'busy', pick() {} } });
  assert.equal(quoteOf(draw({ entries })).disabled, 'busy', 'a new reason reaches the messages');
});

test('only the reply still being written is laid out at the slower pace, and only while the conversation is live', t => {
  let decorations = reader();
  const draw = feedHarness(t, () => decorations), entries = conversation(3);
  const growing = tree => [...stepsOf(tree)].filter(([, node]) => node.props.growing).map(([key]) => key);
  assert.deepEqual(growing(draw({ entries })), ['a2']);
  assert.deepEqual(growing(draw({ entries, live: false })), []);
  assert.deepEqual(growing(draw({ entries: [...entries, entry('u3', 'user', 100)] })), [], 'a round whose reply is done grows nothing');
  const turn = stepsOf(draw({ entries })).get('a2');
  const reply = elements(turn.type.type(turn.props)).find(node => node.props?.entry?.id === 'a2');
  assert.equal(reply.props.growing, true, 'the turn hands it to the reply');
});

test('a growing answer changing several times within 0.1 s is laid out once; when it ends its whole text is laid out at once', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  stubGlobals(t, { window: {} });
  const view = hookHarness('src/features/reading/Markdown.tsx', {
    dompurify: { __esModule: true, default: () => ({ sanitize: html => html, isSupported: true }) },
    './markdown-escape': { readingMarked: { parse: text => text } }, './useLongMarkdown': { QUICK: 1e6, useLongMarkdown: () => undefined },
    './markdown-math-sanitize.ts': { allowReadingMath() {}, mathDisplayClass: 'math-display', mathSourceAttribute: 'data-math', readingMathAttributes: [] },
    './i18n': { t: text => text, currentLanguage: () => 'en' }, './reading-paths': { FILE_POSITION: /^$/, markReadingPaths() {} }, './PathText': { PathText: none },
    './owner-mention.ts': { ownerAskParts: () => null },
  });
  t.after(() => view.dispose());
  // What reaches the layout (MarkdownText) after each render.
  const laid = [], draw = (text, growing = true) => { laid.push(view.render('Markdown', { text, growing }).result.props.text); };
  draw('a');
  for (const text of ['ab', 'abc', 'abcd']) { t.mock.timers.tick(20); draw(text); }
  assert.deepEqual(laid, ['a', 'a', 'a', 'a'], 'the words wait for the pace');
  t.mock.timers.tick(40); draw('abcd');
  assert.deepEqual(laid.slice(4), ['abcd'], 'one layout 0.1 s after the last, with the newest words');
  t.mock.timers.tick(30); draw('abcde');
  assert.equal(laid.at(-1), 'abcd');
  draw('abcdef', false);
  assert.equal(laid.at(-1), 'abcdef', 'the end is laid out at once, its last words included');
  t.mock.timers.tick(200); draw('abcdef', false);
  assert.equal(laid.at(-1), 'abcdef');
  assert.equal(new Set(laid).size, 3, 'three layouts in all: the first words, one paced update and the end');
  laid.length = 0; draw('x', false); assert.deepEqual(laid, ['x'], 'a finished message is laid out as it changes');
});

test('the rail’s end is the column’s last step, marked as the column changes, with no later-sibling selector left', t => {
  let notify;
  stubGlobals(t, { MutationObserver: class { constructor(callback) { notify = callback; } observe() {} disconnect() {} } });
  const step = () => { const attributes = new Set(); return { attributes, setAttribute: name => attributes.add(name), removeAttribute: name => attributes.delete(name) }; };
  let steps = [step(), step()];
  const column = { current: { querySelectorAll: selector => { assert.equal(selector, ':scope > .reading-step'); return steps; } } };
  const draw = feedHarness(t, () => null, column);
  draw({ entries: conversation(1) });
  const marked = () => steps.map(item => item.attributes.has('data-rail-end'));
  assert.deepEqual(marked(), [false, true]);
  const old = steps; steps = [...old, step()]; notify();
  assert.deepEqual(marked(), [false, false, true]);
  assert.equal(old[1].attributes.has('data-rail-end'), false, 'the earlier end loses its mark');
  const flow = readCss('src/features/reading/reading-flow.css');
  assert.equal(flow.blocks.some(({ selectors }) => selectors.some(selector => selector.includes(':has(~'))), false);
  const hidden = flow.blocks.filter(({ selectors }) => selectors.includes('.reading-step[data-rail-end]::before'));
  assert.deepEqual(hidden.map(block => block.selectors), [['.reading-step:last-child::before', '.reading-step[data-rail-end]::before']]);
});
