const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const none = () => null, fill = text => text;

// The scrolled conversation with its layout stood in: a view 200 high, followed to its end.
function scroller(t) {
  const handlers = {}, frames = [], body = { contains: () => true };
  let resized;
  const node = { scrollTop: 0, scrollHeight: 2000, clientHeight: 200, removeEventListener() {}, addEventListener(name, handler) { handlers[name] = handler; },
    scrollTo({ top }) { this.scrollTop = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight)); } };
  stubGlobals(t, { window: { addEventListener() {}, removeEventListener() {} }, cancelAnimationFrame() {},
    requestAnimationFrame: run => frames.push(run), ResizeObserver: class { constructor(run) { resized = run; } observe() {} disconnect() {} } });
  const view = hookHarness('src/features/reading/useStickToBottom.ts');
  stubGlobals(t, {}, () => view.dispose());
  const container = { current: node }, content = { current: body }, list = [{ id: 'a' }];
  const draw = () => view.render('useStickToBottom', container, content, list, 's').result;
  const frame = () => { for (const run of frames.splice(0)) run(); };
  draw(); frame();
  // A press on something that folds, `top` being where it stands in the content; the browser clamps the scroll to the new height, then runs the frame
  // and reports the size, in that order.
  const press = (button, height, moved = 0) => {
    const target = { closest: selector => selector.includes(button.kind) ? target : null, isConnected: true, getBoundingClientRect: () => ({ top: button.top - node.scrollTop }) };
    handlers.click?.({ target });
    button.top += moved; node.scrollHeight = height; node.scrollTop = Math.min(node.scrollTop, height - node.clientHeight);
    frame(); resized();
    return draw();
  };
  return { node, press, grow: height => { node.scrollHeight = height; resized(); frame(); }, draw };
}

test('words unfolded at the end of the conversation stay where they are, and the end is followed again once the reader is back there', t => {
  const h = scroller(t), more = { kind: '[aria-expanded]', top: 1900 };
  assert.equal(h.node.scrollTop, 1800);
  assert.equal(h.press(more, 3000, 1000).stuck, false, 'the view is no longer at the end');
  assert.equal(h.node.scrollTop, 1800, 'the first unfolded line has not moved');
  h.grow(3100);
  assert.equal(h.node.scrollTop, 1800, 'a reply growing below moves nothing');
  h.node.scrollTop = 2880;
  assert.equal(h.press(more, 2100, -1000).stuck, true, 'folded again, the end is in view');
  assert.equal(h.node.scrollTop, 1900); h.grow(2200); assert.equal(h.node.scrollTop, 2000, 'and is followed');
});

test('folding long words away from the end leaves the button under the pointer; a press on anything else still follows the end', t => {
  const h = scroller(t);
  h.press({ kind: '[aria-expanded]', top: 1900 }, 9000, 3000);
  h.node.scrollTop = 4800;
  const less = { kind: '[aria-expanded]', top: 4900 }, stood = less.top - h.node.scrollTop;
  h.press(less, 6000, -3000);
  assert.equal(less.top - h.node.scrollTop, stood);
  const other = scroller(t);
  other.press({ kind: 'nothing', top: 1900 }, 3000);
  assert.equal(other.node.scrollTop, 2800, 'growth that no press asked for is followed');
});

// A menu on its own hooks, with the listeners it puts on the document.
function menuListeners(t) {
  const listeners = {}, items = [{ focus() {} }], node = { querySelector: () => items[0], querySelectorAll: () => items, contains: target => target === 'inside' };
  const add = (type, run) => { listeners[type] = run; }, remove = type => { delete listeners[type]; };
  stubGlobals(t, { window: { innerWidth: 1000, innerHeight: 800 }, innerWidth: 1000, addEventListener: add, removeEventListener: remove,
    document: { activeElement: null, addEventListener: add, removeEventListener: remove } });
  return { listeners, node };
}
const icons = new Proxy({}, { get: () => none }), portal = { createPortal: node => node };

test('a message’s menu stays while a reply streams and scrolls the conversation by itself, and closes as the reader scrolls', t => {
  const { listeners, node } = menuListeners(t);
  let closed = 0;
  const menu = hookHarness('src/features/reading/MessageMenu.tsx', { '@phosphor-icons/react': icons, './i18n': { t: fill }, './NativeToast': { NativeToast: none },
    'react-dom': portal, './message-menu': require('../src/features/reading/message-menu.ts'), './reply-links.ts': {} }, { useRef: initial => ({ current: initial ?? node }) });
  stubGlobals(t, {}, () => menu.dispose());
  menu.render('MessageMenu', { place: { x: 0, y: 0, selected: '' }, text: 'm', who: 'You', quote: { disabled: null, pick() {} }, onCopy() {}, onClose: () => closed++ });
  for (let piece = 0; piece < 20; piece++) listeners.scroll?.({ target: {} });
  assert.equal(closed, 0, 'twenty pieces followed, here or in another card');
  listeners.wheel({ target: 'inside' }); assert.equal(closed, 0, 'the wheel over the menu itself');
  listeners.wheel({ target: {} }); assert.equal(closed, 1);
  listeners.touchmove({ target: {} }); assert.equal(closed, 2);
});

test('a result’s ··· menu does not float on over a conversation the reader scrolls', t => {
  const { listeners, node } = menuListeners(t);
  node.focus = none; node.getBoundingClientRect = () => ({ right: 500, bottom: 100 });
  const parts = Object.fromEntries(['./role-steps.ts', './file-popup', './PathText', './result-round', './pending-prompts.ts', './owner-mention.ts', './useNow.ts', './elapsed-clock.ts']
    .map(name => [name, {}]));
  const card = hookHarness('src/features/reading/ResultCard.tsx', { ...parts, '@phosphor-icons/react': icons, './i18n': { t: fill }, 'react-dom': portal, './Timeline': { stepTime: none },
    './markdown-escape': {}, './result-round': { resultActions: () => [], lacksPictures: () => false } });
  stubGlobals(t, {}, () => card.dispose());
  const bar = card.load('src/features/reading/ResultCard.tsx').ResultActions({ result: { kind: 'text', reply: 'r', written: [] }, projectId: 'p', canSend: true });
  const more = elements(bar).find(element => element.type?.name === 'ResultMenu');
  card.load('src/features/reading/ResultCard.tsx').Drawn = () => {
    const tree = more.type(more.props);
    for (const element of elements(tree)) if (element.props.ref) element.props.ref.current = node;
    return tree;
  };
  const menu = () => elements(card.render('Drawn').result).find(element => element.props.role === 'menu');
  menu(); elements(card.render('Drawn').result).find(element => element.props['aria-haspopup'] === 'menu').props.onClick();
  assert.ok(menu(), 'open');
  listeners.wheel({ target: 'inside' }); assert.ok(menu());
  listeners.wheel({ target: {} }); assert.equal(menu(), undefined);
});

test('the card of a “!” line still running folds at one press and stays as the reader left it when the line ends', t => {
  const step = done => ({ id: 'shell:1', role: 'tool', at: 1, tool: { kind: 'command', tool: 'command', target: 'npm run dev', detail: '', output: 'ready', done, failed: false } });
  const view = conversationView({ './useVisibleTail': require('../src/features/reading/useVisibleTail.ts'), './result-round': require('../src/features/reading/result-round.ts'),
    './reply-links.ts': { generatedCopies: () => new Map() }, './useReadingPaths': { useReadingPaths: () => ({ ref: { current: null } }) },
    './Timeline': { TimelineStep: none, AgentTurnItem: none, stepTime: () => '' }, './ResultCard': { StepState: none, groupSummary: () => '' },
    './FileCards': { FileCards: none, previewable: () => false }, './action-text': { stepVerb: () => '' }, './PathText': { PathText: none } },
    { useContext: () => ({ start: 0, status: null, running: false, beforeResult: null, afterResult: null }) });
  t.after(() => view.dispose());
  // The feed, its turn, the turn's steps and their card drawn in one go, so the card keeps its own state from draw to draw.
  const feed = view.load('src/features/reading/ConversationFeed.tsx');
  const inside = (tree, prop) => { const node = elements(tree).find(each => each.props?.[prop]); return node.type.type(node.props); };
  feed.Card = props => inside(inside(inside(feed.ConversationFeed(props), 'turn'), 'block'), 'entries');
  const head = done => elements(view.render('Card', { agent: 'claude', projectId: 'p', live: true, entries: [step(done)], onError() {} }).result).find(node => node.type === 'button');
  assert.equal(head(false).props['aria-expanded'], true, 'a running line shows what it prints');
  head(false).props.onClick();
  assert.equal(head(false).props['aria-expanded'], false, 'one press folds it');
  assert.equal(head(true).props['aria-expanded'], false, 'and it does not open by itself as the line ends');
  head(true).props.onClick();
  assert.equal(head(true).props['aria-expanded'], true);
});

test('in a narrow card the line about a long silence wraps, and a long path in a status line breaks, so neither scrolls the conversation sideways', () => {
  const sheet = readCss('src/features/reading/reading.css'), rule = selector => sheet.rule(selector) ?? {};
  assert.equal(rule('.reading-status > small').flex, 'none', 'the time keeps its width');
  assert.equal(rule('.reading-status > .reading-status-quiet').flex, '0 1 auto');
  assert.equal(rule('.reading-status > .reading-status-quiet')['min-width'], '0');
  assert.equal(rule('.reading-status')['overflow-wrap'], 'anywhere');
});

// Widths of the longest pair and of the three picture actions in English, in the app's 13px (14px semibold for a card's buttons) Segoe UI.
const WIDTHS = { 'Ask more': 54, 'Copy answer': 73.3, 'Submit answers': 100, "Don't answer": 83.8 };
const px = (value, spaces = { 'var(--space-1)': 4, 'var(--space-2)': 8, 'var(--space-3)': 12 }) => spaces[value] ?? parseFloat(value);

test('in the smallest card (a column of 253px) the English actions under a reply and the ··· stay on one line with their words', () => {
  const sheet = readCss('src/features/reading/result-card.css'), COLUMN = 253, MORE = 32;
  const compact = sheet.rule('.result-button', '@container (max-width: 268px)') ?? {};
  const needed = ({ gap, padding }) => ['Ask more', 'Copy answer'].reduce((sum, label) => sum + WIDTHS[label] + 14 + px(gap) + 2 * px(padding.split(' ')[1]) + 8, MORE);
  assert.ok(needed(sheet.rule('.result-button')) <= 268, 'wider than that, the usual spacing fits');
  assert.ok(needed({ ...sheet.rule('.result-button'), ...compact }) <= COLUMN);
  assert.equal(sheet.rule('.result-button > span', '@container (max-width: 253px)'), undefined);
  // Longer words, or a larger text size, are cut in their button: the row never breaks.
  assert.equal(sheet.rule('.result-actions')['flex-wrap'], undefined);
  assert.equal(sheet.rule('.result-more').flex, 'none');
  assert.partialDeepStrictEqual(sheet.rule('.result-button > span'), { overflow: 'hidden', 'text-overflow': 'ellipsis' });
});

test('in the smallest card a question’s two English buttons stand side by side', () => {
  const sheet = readCss('src/features/reading/reading.css'), ROW = 253 - 2 - 2 * 16, BORDERS = 4;
  const row = sheet.rule('.reading-question-actions'), compact = sheet.rule('.reading-question-actions .button', '@container reading-actions (max-width: 260px)') ?? {};
  const needed = (size, padding) => (WIDTHS['Submit answers'] + WIDTHS["Don't answer"]) * size / 14 + 4 * padding + BORDERS + px(row.gap);
  assert.equal(row.container, 'reading-actions / inline-size');
  assert.ok(needed(14, 16) <= 260, 'wider than that, the usual button fits');
  assert.equal(compact['font-size'], 'calc(var(--fs-ui) * var(--reading-text))');
  assert.ok(needed(13, px((compact.padding ?? '0 16px').split(' ')[1])) <= ROW);
});

test('the focused project search draws one ring, on its rounded box, and the field inside it none', () => {
  const sheet = readCss('src/shared/styles/styles.css');
  assert.equal(sheet.rule('.search-input input:focus-visible')?.outline, 'none', 'it outranks the shared focus ring, which .search-input input does not');
  assert.equal(sheet.rule('.search-input:has(input:focus-visible)')?.outline, '1px solid var(--focus-ring)', 'with the box’s own 1px border in that colour: 2px');
  assert.equal(sheet.rule('.search-input:focus-within')['border-color'], 'var(--focus-ring)');
});

test('the line under an ended session keeps its two buttons together under its words, without a rule that restyles every message', () => {
  const sheet = readCss('src/features/native-session/native-session.css');
  const weighed = sheet.blocks.flatMap(({ selectors }) => selectors).filter(selector => selector.includes('.native-ended') && selector.includes(':has('));
  assert.deepEqual(weighed, [], ':has() with a sibling in it is weighed for every element put on the page');
  assert.equal(sheet.rule('.native-ended')['flex-wrap'], 'wrap');
  assert.equal(sheet.rule('.native-ended > span').flex, '1 1 240px', 'the words are not squeezed beside the buttons');
  assert.equal(sheet.rule('.native-ended > div').display, 'flex', 'two buttons go to the next line together');
});
