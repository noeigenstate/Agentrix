// A small card's written code is colored by elements put into its text, and only there: the text nodes come back as they were.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { replyPainter } = require('../src/features/reading/code-paint.ts');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

class Node {
  constructor(nodeType, data) { Object.assign(this, { nodeType, data, childNodes: [], parent: null, className: '', style: { getPropertyValue: () => '' }, classList: { contains: () => false } }); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.childNodes.push(node); } return this; }
  after(...nodes) { const all = this.parent.childNodes; all.splice(all.indexOf(this) + 1, 0, ...nodes); for (const node of nodes) node.parent = this.parent; }
  remove() { this.parent.childNodes = this.parent.childNodes.filter(node => node !== this); this.parent = null; }
  get texts() { return this.nodeType === 3 ? [this] : this.childNodes.flatMap(node => node.texts); }
  get textContent() { return this.texts.map(({ data }) => data).join(''); }
  set textContent(data) { this.childNodes = []; this.append(new Node(3, data)); }
  get firstChild() { return this.childNodes[0]; }
  get parentElement() { return this.parent; }
  get lastElementChild() { return this.childNodes.at(-1); }
  get spans() { return this.childNodes.flatMap(node => node.className.startsWith('code-') ? [`${node.className.slice(5)}:${node.textContent}`] : node.spans); }
  contains(node) { return !!node && (node === this || this.contains(node.parent)); }
  querySelector() { return null; }
  querySelectorAll(selector) { return selector.endsWith('pre') ? [this.childNodes[0]] : selector.startsWith('.') ? this.childNodes.map(frame => frame.childNodes[0].childNodes[0]) : []; }
}
const looks = [];
// One project's card with a reply of code blocks. show() is the commit that opens, covers or shrinks it.
function card(t, ...sources) {
  const painter = replyPainter(); t.after(() => painter.clear());
  const highlights = new Map(), slot = { style: {}, closest: () => shell }, shell = {}, root = new Node(1), reply = new Node(1), frames = [];
  let place = 'small', told = null, moved = null, range = null;
  const closest = name => ({ '.project-slot': slot, '.focus-mode': place === 'small' ? null : shell })[name];
  const blocks = sources.map(parts => {
    const frame = new Node(1), pre = new Node(1), code = new Node(1); pre.closest = closest; code.closest = () => frame; code.className = 'language-ts';
    code.append(...[parts].flat().map((part, index) => index % 2 ? new Node(1).append(new Node(3, part)) : new Node(3, part)));
    reply.append(frame.append(pre.append(code)));
    return { frame, pre, code, whole: code.textContent, nodes: code.texts };
  });
  root.append(reply);
  stubGlobals(t, {
    Highlight: class extends Set {}, CSS: { highlights }, NodeFilter: { SHOW_TEXT: 4 }, StaticRange: class { constructor(at) { Object.assign(this, at); } }, innerHeight: 100,
    IntersectionObserver: class { constructor(look) { looks.push(look); } observe() {} unobserve() {} }, getComputedStyle: () => ({ lineHeight: '20px' }),
    MutationObserver: class { constructor(run) { told = run; } observe() {} disconnect() { told = null; } }, requestAnimationFrame: run => frames.push(run),
    window: { addEventListener() {}, removeEventListener() {} }, getSelection: () => ({ rangeCount: range ? 1 : 0, getRangeAt: () => range }),
    document: { addEventListener: (name, run) => { if (name === 'selectionchange') moved = run; }, removeEventListener() {},
      createElement: () => new Node(1), createTextNode: data => new Node(3, data),
      createTreeWalker: box => ({ currentNode: null, nextNode() { const { texts } = box.nodeType ? box : root; return !!(this.currentNode = texts[texts.indexOf(this.currentNode) + 1]); } }) },
  });
  return { blocks, reply, painter, watched: () => !!told, frame: () => frames.splice(0).forEach(run => run()),
    ranges: () => [...highlights.values()].reduce((sum, held) => sum + held.size, 0), select: node => { range = node && { intersectsNode: box => box.contains(node) }; moved(); },
    show(next) { place = next; slot.style.display = next === 'covered' ? 'none' : ''; told(); },
    look: (target, isIntersecting, width = 300) => looks[0]([{ target, isIntersecting, boundingClientRect: { width } }]) };
}
const untouched = ({ code, whole, nodes }) => { assert.equal(code.textContent, whole); assert.deepEqual(code.texts, nodes); assert.deepEqual(code.spans, []); };

test('written code in a small card is colored by elements, a path in it left standing; opened it has the ranges and its own text nodes, closed the elements', t => {
  const { blocks: [block], reply, painter, ranges, show, watched } = card(t, ['\tlet a = 1;\n\n// see ', 'src/a.ts', ' now\nlet b']), path = block.code.childNodes[1];
  const inks = ['keyword:let', 'number:1', 'comment:// see ', 'comment:src/a.ts', 'comment: now', 'keyword:let'];
  painter.paint(reply);
  assert.deepEqual([block.code.spans, ranges(), block.code.textContent], [inks, 0, block.whole]);
  assert.ok(block.code.childNodes.includes(path));
  show('opened'); assert.equal(ranges(), 4); untouched(block);
  show('covered'); assert.deepEqual([block.code.spans, ranges()], [inks, 0], 'colored before it comes back');
  show('small'); assert.deepEqual(block.code.spans, inks);
  painter.clear(); untouched(block); assert.deepEqual([ranges(), watched()], [0, false]);
});

test('the block words may still come to keeps its ranges; one taken apart for a change is whole again, and colored by the next paint', t => {
  const { blocks: [one, two], reply, painter, ranges } = card(t, 'let a', 'let b');
  painter.paint(reply, true);
  assert.deepEqual([one.code.spans, ranges()], [['keyword:let'], 1]); untouched(two);
  painter.plain(one.frame); untouched(one);
  painter.paint(reply, true); assert.deepEqual(one.code.spans, ['keyword:let']);
  painter.paint(reply); assert.deepEqual([two.code.spans, ranges()], [['keyword:let'], 0]);
});

test('code the reader has selected in keeps the nodes it has, and its colors', t => {
  const { blocks: [block], reply, painter, ranges, show, select } = card(t, 'let a');
  painter.paint(reply, true); select(block.nodes[0]);
  painter.paint(reply); untouched(block); assert.equal(ranges(), 1);
  select(null); show('covered'); show('small');
  painter.paint(reply, true); painter.paint(reply);
  assert.deepEqual([block.code.spans, ranges()], [['keyword:let'], 0]);
});

test('elements stand only near the view: they go with the next drawing of a reply being written, at once in a written one, and stay behind an opened project', t => {
  const { blocks: [block], reply, painter, look } = card(t, 'let a', 'let b');
  painter.paint(reply, true); look(block.pre, false);
  assert.equal(block.code.spans.length, 1); painter.paint(reply, true); untouched(block);
  look(block.pre, true); assert.equal(block.code.spans.length, 1);
  painter.paint(reply); look(block.pre, false, 0); assert.equal(block.code.spans.length, 1);
  look(block.pre, false); untouched(block);
});

test('of a tall block only the lines near the view are elements', t => {
  const { blocks: [block], reply, painter, frame } = card(t, Array.from({ length: 1000 }, (_, row) => `let a = ${row}`).join('\n'));
  block.pre.getBoundingClientRect = () => ({ top: -10_000, height: 20_000 });
  painter.paint(reply); frame();
  const numbers = block.code.spans.filter(word => word.startsWith('number'));
  assert.deepEqual([numbers[0], numbers.at(-1), block.code.textContent === block.whole], ['number:485', 'number:520', true]);
});
