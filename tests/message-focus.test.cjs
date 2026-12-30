// The keyboard in a conversation: its messages are one Tab stop with a short name each; and what quote the answer above keeps as the next turn begins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { joinMessages, focusedMessage, moveMessage, messageStart } = require('../src/features/reading/message-focus.ts');

// A conversation of messages in order; the focus moves as in the browser: focusout first, then the message hears it (MessageCard's onFocus).
function conversation() {
  const page = { activeElement: null }, cards = [], heard = [], scrolled = [];
  const feed = { ownerDocument: page, isConnected: true, contains: node => cards.includes(node) || node === 'link', addEventListener: (name, run) => heard.push([name, run]),
    querySelectorAll: () => cards };
  const leaveTo = target => { page.activeElement = target; for (const [name, run] of heard) if (name === 'focusout') run({ relatedTarget: target }); };
  const add = (id, at = cards.length) => {
    const card = { id, tabIndex: 0, folded: false, closest: selector => selector === '[hidden]' ? card.folded ? {} : null : feed,
      compareDocumentPosition: other => cards.indexOf(other) > cards.indexOf(card) ? 4 : 2,
      focus: options => { assert.deepEqual(options, { preventScroll: true }); leaveTo(card); focusedMessage(card); }, scrollIntoView: options => scrolled.push([id, options.block]) };
    cards.splice(at, 0, card);
    card.leave = joinMessages(card);
    return card;
  };
  return { page, cards, heard, scrolled, add, leaveTo, stops: () => cards.filter(card => card.tabIndex === 0).map(card => card.id) };
}
const key = (name, held = {}) => ({ key: name, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...held });

test('the messages are one Tab stop: the newest, until the reader goes to another; a new message or an earlier page takes it from nobody reading', () => {
  const { page, add, stops, leaveTo, heard, cards } = conversation(), [a, b] = ['a', 'b', 'c'].map(id => add(id));
  assert.deepEqual([stops(), heard.length], [['c'], 1], 'and the conversation is listened to once');
  add('earlier', 0);
  assert.deepEqual(stops(), ['c']);
  b.focus({ preventScroll: true }); add('d');
  assert.deepEqual([stops(), page.activeElement.id], [['b'], 'b']);
  leaveTo('link'); assert.deepEqual(stops(), ['b'], 'a link inside is still the conversation');
  leaveTo('composer'); assert.deepEqual(stops(), ['d'], 'left, it is the newest again');
  a.focus({ preventScroll: true }); page.activeElement = null;
  cards.splice(cards.indexOf(a), 1); a.leave();
  assert.deepEqual(stops(), ['d'], 'a stop that went leaves another');
});

test('the arrows, Home and End go from message to message, past folded ones; at an end, or with a modifier, the key stays the view’s', () => {
  const { page, add, stops, scrolled } = conversation(), [a, b, c, d] = ['a', 'b', 'c', 'd'].map(id => add(id));
  b.folded = true;
  const go = (from, name, held) => [moveMessage(from, key(name, held)), page.activeElement?.id];
  assert.deepEqual([go(d, 'ArrowUp'), go(c, 'ArrowUp'), go(a, 'ArrowDown'), go(c, 'End'), go(d, 'Home')], [[true, 'c'], [true, 'a'], [true, 'c'], [true, 'd'], [true, 'a']]);
  assert.deepEqual([stops(), scrolled.at(-1)], [['a'], ['a', 'nearest']]);
  for (const [from, name, held] of [[a, 'ArrowUp'], [a, 'Home'], [d, 'ArrowDown'], [d, 'End'], [c, 'ArrowDown', { shiftKey: true }], [c, 'Home', { ctrlKey: true }], [c, 'PageDown'], [c, ' ']]) {
    assert.deepEqual(go(from, name, held), [false, 'a'], name);
  }
});

test('a message is named by who said it and how its words begin, on one plain line; its keys are its own, not those of a link inside', () => {
  assert.equal(messageStart('## 结论\n\n- **通过**，见 [报告](a.md)'), '结论 通过，见 报告');
  assert.equal(messageStart('> 界面保持现状\n\n没有动。'), '没有动。', 'the quote it opens with is not its words');
  assert.deepEqual([messageStart('长'.repeat(5000)).length, messageStart('```')], [61, '']);
  const { MessageCard } = rendererLoader({ react: { useState: value => [value, () => {}], useRef: value => ({ current: value }), useEffect() {} }, './i18n': { t: text => text },
    '@phosphor-icons/react': {}, './NativeToast': {}, './message-menu': require('../src/features/reading/message-menu.ts') })('src/features/reading/MessageMenu.tsx');
  const { props } = MessageCard({ id: 'a', className: 'reading-user', text: '你好', who: '我', quote: { disabled: null, pick() {} }, onError() {}, children: null });
  assert.deepEqual([props.role, props['aria-label']], ['article', '我：你好']);
  const { page, add } = conversation(), [a, b] = ['a', 'b'].map(id => add(id)), press = target => {
    let prevented = false;
    props.onKeyDown({ ...key('ArrowUp'), target, currentTarget: b, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  assert.deepEqual([press('link'), page.activeElement], [false, null]);
  assert.deepEqual([press(b), page.activeElement], [true, a]);
});

// The suspected loss: the quote a view puts at the head of the latest answer belongs to the latest round (conversation-feed-polish.test.cjs pins that it goes
// with the round); the messages an answer quotes itself are read from the records and stay.
test('as the next turn begins the answer above keeps the messages it quotes itself; only the latest round’s own quote moves on', t => {
  const { latestResult } = require('../src/features/reading/result-round.ts'), none = () => null, ReplyQuote = () => null;
  let decorations;
  const view = conversationView({
    './ReplyQuote': { quotedAsks: asks => asks, ReplyQuote }, './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'),
    './MessageMenu': { MessageCard: none },
    './result-round': require('../src/features/reading/result-round.ts'), './reply-links.ts': { generatedCopies: () => new Map() },
    './ResultCard': { ReplyFacts: none, RunningStatus: none },
    './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) }, './Timeline': { TimelineStep: none, AgentTurnItem: none, AgentMark: none, stepTime: () => '' },
    './FileCards': { FileCards: none, previewable: () => false }, './user-speaker.ts': { leadName: none, memberNames: () => [], userSpeaker: () => ({}) },
  }, { useContext: () => decorations, useMemo: run => run() });
  t.after(() => view.dispose());
  const user = (id, at) => ({ id, at, role: 'user', text: `问题 ${id}` }), says = (id, at, text) => ({ id, at, role: 'assistant', text });
  // The messages quoted at the head of the first answer's turn, and by the answer itself.
  const quotes = (entries, running) => {
    const result = running ? null : latestResult(entries, { idle: true, interrupted: false });
    decorations = { start: 0, status: running ? '…' : null, running, asks: result?.asks, anchor: result?.anchor, beforeResult: null, afterResult: null };
    const { result: tree } = view.render('ConversationFeed', { entries, agent: 'claude', projectId: 'p', live: running, onError() {} });
    const turn = elements(tree).find(node => node.props.turn?.blocks.some(block => block.entry?.id === 'a1')), drawn = elements(turn.type.type(turn.props));
    const reply = drawn.find(node => node.props.entry?.id === 'a1' && node.props.agent);
    const asked = nodes => nodes.filter(node => node.type === ReplyQuote).flatMap(node => node.props.asks.map(ask => ask.id));
    return { head: asked(drawn), own: asked(elements(reply.type.type(reply.props))) };
  };
  const next = [user('u2', 3), says('a2', 4, '好')];
  for (const [text, before, after] of [['> 问题 u1\n\n没有动。', { head: [], own: ['u1'] }, { head: [], own: ['u1'] }], ['没有动。', { head: ['u1'], own: [] }, { head: [], own: [] }]]) {
    const round = [user('u1', 1), says('a1', 2, text)];
    assert.deepEqual([quotes(round, false), quotes([...round, next[0]], true), quotes([...round, ...next], true), quotes([...round, ...next], false)], [before, after, after, after]);
  }
});
