// A long conversation costs a frame no more than a short one: a reply out of view is watched as one element.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { replyPainter } = require('../src/features/reading/code-paint.ts');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');

const HIGH = 100, VIEW = 1000, seen = new Set();
let told;
const textNode = data => ({ nodeType: 3, data });
const box = (top, data) => ({ childNodes: [textNode(data)], textContent: data, getBoundingClientRect: () => ({ top: top(), bottom: top() + HIGH, width: 300 }) });
// A conversation of replies, each of blocks with a table of counts after each, HIGH a piece. look() is what the browser tells after a frame.
function conversation(t, replies, blocks) {
  const highlights = new Map(), page = { scroll: 0, shown: true, replies: [] };
  t.after(() => page.replies.forEach(({ painter }) => painter.clear()));
  stubGlobals(t, {
    Highlight: Set, CSS: { highlights }, NodeFilter: { SHOW_TEXT: 4 }, StaticRange: class { constructor(at) { Object.assign(this, at); } },
    IntersectionObserver: class { constructor(run) { told = run; } observe(target) { seen.add(target); } unobserve(target) { seen.delete(target); } }, getSelection: () => null,
    document: { addEventListener() {}, removeEventListener() {},
      createTreeWalker: ({ childNodes }) => { let at = -1; return { nextNode: () => ++at < childNodes.length, get currentNode() { return childNodes[at]; } }; } },
  });
  page.replies = Array.from({ length: replies }, (_, index) => {
    const at = place => () => (index * blocks * 2 + place) * HIGH - page.scroll, codes = [], cells = [];
    const frame = { querySelector: () => null, classList: { contains: () => false }, style: { getPropertyValue: () => '' } };
    const add = () => {
      const place = codes.length * 2, pre = box(at(place), 'let a'), cell = box(at(place + 1), '+1 −2');
      pre.closest = () => null;
      codes.push({ className: 'language-ts', childNodes: pre.childNodes, firstChild: pre.childNodes[0], textContent: 'let a', parentElement: pre, closest: () => frame }); cells.push(cell);
    };
    for (let count = 0; count < blocks; count++) add();
    const reply = { codes, cells, add, getBoundingClientRect: () => ({ top: at(0)(), bottom: at(codes.length * 2)(), width: 300 }),
      querySelectorAll: selector => selector.includes('pre > code') ? codes : cells };
    return Object.assign(reply, { painter: replyPainter() });
  });
  page.look = () => told([...seen].map(target => {
    const { top, bottom, width } = target.getBoundingClientRect(), isIntersecting = page.shown && bottom > 0 && top < VIEW;
    return { target, isIntersecting, boundingClientRect: { width: page.shown ? width : 0 }, intersectionRect: { top: Math.max(0, top), bottom: Math.min(VIEW, bottom) } };
  }));
  page.jump = to => { page.scroll = to; page.look(); };
  page.held = () => [...highlights.values()].flatMap(ranges => [...ranges]).length;
  return page;
}
// What a view of VIEW holds: five blocks of one keyword and five counts of two signs.
const IN_VIEW = 5 * 1 + 5 * 2;

test('a long conversation has the browser watch its replies, one element each, and the blocks and counts of the ones near the view alone', t => {
  const page = conversation(t, 12, 40);
  for (const reply of page.replies) reply.painter.paint(reply);
  assert.equal(page.held(), 12 * 40 * 3, 'taken as in view until the browser has looked');
  page.look();
  assert.deepEqual([seen.size, page.held()], [12 + 80, IN_VIEW]);
  const growing = page.replies[0];
  growing.add(); growing.painter.paint(growing, true);
  assert.equal(seen.size, 12 + 82, 'what comes to a reply in view is watched');
  page.replies[11].add(); page.replies[11].painter.paint(page.replies[11], true);
  assert.deepEqual([seen.size, page.held()], [12 + 82, IN_VIEW + 3], 'what comes to one out of view is not, and holds nothing');
});

test('a jump far away colors what is there as the browser first tells of it, and what it left holds nothing; the words are the text nodes they were', t => {
  const page = conversation(t, 12, 40), nodes = page.replies.map(({ codes }) => codes.map(code => code.childNodes[0]));
  for (const reply of page.replies) reply.painter.paint(reply);
  page.look();
  for (const to of [8000 * 7 + 3000, 0, 8000 * 11]) {
    page.jump(to);
    assert.equal(page.held(), IN_VIEW, `${to}`);
  }
  assert.ok(page.replies.every(({ codes }, index) => codes.every((code, at) => code.childNodes[0] === nodes[index][at])), 'so a selection in them stays');
  page.shown = false; page.look();
  assert.equal(page.held(), 0, 'behind an opened project');
  page.replies[11].add(); page.replies[11].painter.paint(page.replies[11], true);
  assert.equal(page.held(), 3, 'what is written there meanwhile has its colors as the card comes back');
  page.shown = true; page.look();
  assert.equal(page.held(), IN_VIEW);
  for (const { painter } of page.replies) painter.clear();
  assert.deepEqual([seen.size, page.held()], [0, 0]);
});

test('a result’s ··· menu is there only where it holds more than the buttons beside it', t => {
  const none = () => null, stands = Object.fromEntries(['./role-steps.ts', './file-popup', './PathText', './pending-prompts.ts', './owner-mention.ts', './useNow.ts', './elapsed-clock.ts',
    './useStickToBottom.ts', './message-menu.ts', './markdown-escape'].map(name => [name, {}]));
  const card = hookHarness('src/features/reading/ResultCard.tsx', { ...stands, '@phosphor-icons/react': new Proxy({}, { get: () => none }), './i18n': { t: text => text }, 'react-dom': {},
    './Timeline': {}, './result-round': require('../src/features/reading/result-round.ts') });
  t.after(() => card.dispose());
  const menu = (result, more = {}) => {
    const row = card.load('src/features/reading/ResultCard.tsx').ResultActions({ result: { reply: 'r', written: [], asks: [], ...result }, projectId: 'p', canSend: true, ...more });
    return [row.props.children].flat(2).find(node => node?.type?.name === 'ResultMenu').props.itemsOf(none).map(({ label }) => label);
  };
  assert.deepEqual(menu({ kind: 'text' }), [], '复制回答 stands beside it');
  assert.deepEqual(menu({ kind: 'code', written: ['a.ts'] }), ['复制回答', '复制改动文件路径']);
  assert.deepEqual(menu({ kind: 'code', reply: '', written: ['a.ts'] }), ['复制改动文件路径']);
  assert.deepEqual(menu({ kind: 'picture', picture: { path: 'a.png' } }), ['复制图片路径']);
  assert.deepEqual(menu({ kind: 'failed', failure: 'x' }), ['复制错误信息']);
});
