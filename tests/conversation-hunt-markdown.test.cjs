const { test } = require('node:test');
const assert = require('node:assert/strict');
const jsx = require('react/jsx-runtime');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const escaping = require('../src/features/reading/markdown-escape.ts');
const { replyFiles, tellMissing } = require('../src/features/reading/reply-files.ts');

// The page as far as a reply is laid out on it: elements, their text nodes, and the few selectors Markdown asks for.
class Node {
  constructor(tag, attributes = {}, text = '') { Object.assign(this, { nodeType: tag ? 1 : 3, nodeName: tag.toUpperCase() || '#text', attributes, data: text, childNodes: [], style: {}, dataset: {} }); }
  get tagName() { return this.nodeName; }
  get nodeValue() { return this.data; }
  get className() { return this.attributes.class ?? ''; }
  set className(name) { this.attributes.class = name; }
  get classList() {
    const names = this.className.split(' ').filter(Boolean), set = list => { this.className = list.join(' '); };
    return { length: names.length, contains: name => names.includes(name), add: (...more) => set([...new Set([...names, ...more])]), remove: (...less) => set(names.filter(name => !less.includes(name))) };
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  getAttributeNames() { return Object.keys(this.attributes); }
  replaceData(at, count, text) { this.data = this.data.slice(0, at) + text + this.data.slice(at + count); }
  isEqualNode(other) { return this.nodeName === other.nodeName && (this.outerHTML ?? this.data) === (other.outerHTML ?? other.data); }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get textContent() { return this.nodeType === 3 ? this.data : this.childNodes.map(node => node.textContent).join(''); }
  set textContent(text) { this.replaceChildren(new Node('', {}, text)); }
  get outerHTML() {
    if (this.nodeType === 3) return undefined;
    const tag = this.nodeName.toLowerCase();
    return `<${tag}${Object.entries(this.attributes).map(([name, value]) => ` ${name}="${value}"`).join('')}>${this.innerHTML}</${tag}>`;
  }
  get innerHTML() { return this.childNodes.map(node => node.outerHTML ?? node.data).join(''); }
  set innerHTML(html) {
    const open = [this]; this.replaceChildren();
    for (const [, close, tag, attributes = '', text] of html.matchAll(/<(\/?)(\w+)([^>]*)>|([^<]+)/g)) {
      if (close) { open.pop(); continue; }
      const node = new Node(tag ?? '', Object.fromEntries([...attributes.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, name, value = '']) => [name, value])), text);
      open.at(-1).append(node);
      if (tag && !/^(?:br|hr|input)$/.test(tag)) open.push(node);
    }
  }
  remove() { const siblings = this.parent?.childNodes; siblings?.splice(siblings.indexOf(this), 1); this.parent = null; }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.childNodes.push(node); } }
  before(node) { node.remove(); this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 0, node); node.parent = this.parent; }
  after(node) { node.remove(); this.parent.childNodes.splice(this.parent.childNodes.indexOf(this) + 1, 0, node); node.parent = this.parent; }
  insertBefore(node, next) { next.before(node); }
  replaceChildren(...nodes) { for (const node of [...this.childNodes]) node.remove(); this.append(...nodes); }
  replaceWith(node) { this.before(node); this.remove(); }
  closest() { return null; }
  contains(node) { return node === this || this.childNodes.some(child => child.contains(node)); }
  matches(selector) { return selector.split(', ').some(one => one[0] === '.' ? this.classList.contains(one.slice(1)) : one[0] === '[' ? one.slice(1, -1) in this.attributes : this.nodeName === one.toUpperCase()); }
  querySelectorAll(selector) {
    if (selector.startsWith(':scope > ')) return this.children.filter(node => node.matches(selector.slice(9)));
    return this.children.flatMap(node => [...node.matches(selector) ? [node] : [], ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

// Markdown on its own rules and hooks. page: the reply's box; select: the reader's selection, null for none; tell: an event of the document.
function view(t) {
  const page = new Node('div'), heard = new Map(), noop = () => {};
  let selected = null, asked = 0;
  Object.assign(page, { addEventListener: noop, removeEventListener: noop });
  stubGlobals(t, { window: {}, getSelection: () => { asked++; return { isCollapsed: !selected, containsNode: node => node === selected }; },
    MutationObserver: class { observe() {} disconnect() {} },
    document: { createElement: tag => new Node(tag), addEventListener: (type, run) => heard.set(type, run), removeEventListener: type => heard.delete(type) } });
  const runtime = Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (type, props, key) => {
    if (props.className === 'reading-markdown') {
      // As React does: the HTML is written where it is another object than the last.
      if (page.given !== props.dangerouslySetInnerHTML) { page.given = props.dangerouslySetInnerHTML; page.innerHTML = page.given.__html; }
      props.ref.current = page;
    }
    return jsx[name](type, props, key);
  }]));
  const harness = hookHarness('src/features/reading/Markdown.tsx', { 'react/jsx-runtime': runtime, 'react-dom': { createPortal: () => null },
    dompurify: { __esModule: true, default: () => ({ sanitize: html => html.replace(/<img [^>]*>/g, ''), isSupported: true }) }, './markdown-escape': escaping,
    './markdown-math-sanitize.ts': { allowReadingMath: noop, mathDisplayClass: 'math-display', mathSourceAttribute: 'data-math', readingMathAttributes: [] },
    './i18n': { t: text => text, currentLanguage: () => 'zh' }, './reading-paths': { FILE_POSITION: /^$/, markReadingPaths: noop }, './PathText': { PathText: noop },
    './markdown-diagram.ts': { drawDiagrams: noop, hasDiagrams: () => false, keepFont: noop, leaveDiagrams: noop }, './diagram-guard.ts': { SHOWN: 3 },
    './useLongMarkdown': { QUICK: 1e6, DOCUMENTS: { language: /^(?:markdown|md)$/, limit: 20000 }, parsedDocument: noop, parsedMarkdown: noop, useLongMarkdown: () => null } });
  t.after(() => harness.dispose());
  const exported = harness.load('src/features/reading/Markdown.tsx');
  exported.Laid = props => { const text = exported.Markdown(props); return text.type(text.props); };
  let last;
  const draw = props => { last = props; harness.render('Laid', props); return page.innerHTML; };
  return { page, draw, heard, asked: () => asked, select: on => { selected = on ? page : null; }, tell: type => { heard.get(type)?.(); return draw(last); } };
}

test('a streamed document with code in it shows its last words in Source, and gives them to 复制, as it does in Preview', t => {
  const { page, draw } = view(t), written = '~~~~markdown\n# How to build\n\n~~~js\nlet a=1\n~~~\n\nFirst';
  draw({ text: written, growing: true });
  draw({ text: `${written} step. 最后一步\n~~~~\n`, growing: false });
  const [frame] = page.children;
  assert.match(frame.querySelector('.reading-code-doc').textContent, /First step\. 最后一步/);
  assert.match(frame.querySelector(':scope > pre').textContent, /First step\. 最后一步/);
});

const SAID = '做好了。第二句话很长。第三句话保留。';
test('a reply that ends under a selection keeps the text it is in; its opening is set apart once the selection has left, and not amid a press', t => {
  const { page, draw, select, tell, heard, asked } = view(t);
  draw({ text: SAID, growing: true });
  const words = page.children[0].childNodes[0];
  assert.equal(asked(), 0, 'a growing reply asks for no selection');
  select(true); draw({ text: SAID, growing: false, lead: null });
  assert.deepEqual([page.children.length, page.children[0].childNodes[0] === words, words.data], [1, true, SAID]);
  tell('selectionchange'); assert.equal(words.data, SAID, 'the selection moved within the reply');
  tell('pointerdown'); select(false); tell('selectionchange');
  assert.equal(words.data, SAID, 'a press that may begin another selection');
  tell('pointerup');
  assert.deepEqual(page.children.map(node => [node.className, node.textContent]), [['reading-lead', '做好了。'], ['', '第二句话很长。第三句话保留。']]);
  assert.equal(heard.size, 0);
  select(true); assert.match(draw({ text: SAID, growing: false, lead: null }), /reading-lead/, 'a later selection takes nothing back');
});

test('a reply that ends with nothing selected, or one shown already written, is led by its opening at once', t => {
  for (const grows of [true, false]) {
    const { page, draw, select } = view(t);
    if (grows) draw({ text: SAID, growing: true }); else select(true);
    draw({ text: SAID, growing: false, lead: null });
    assert.deepEqual(page.children.map(node => node.textContent), ['做好了。', '第二句话很长。第三句话保留。']);
  }
});

const pictures = count => Array.from({ length: count }, (_, index) => `![流程 ${index + 1}](out/d${index + 1}.png)`);
test('a picture past the eight cards stays in its place as a link by its words; those with a card are left to it', t => {
  const { draw } = view(t), text = pictures(9).join('\n\n');
  assert.equal(replyFiles(text).length, 8);
  assert.doesNotMatch(draw({ text, growing: true }), /<a /);
  assert.match(draw({ text, growing: false }), /^(?:<p><\/p>\n?){8}<p><a href="out\/d9\.png">流程 9<\/a><\/p>\n?$/);
  assert.doesNotMatch(draw({ text: pictures(8).join('\n\n') }), /<a |流程/);
  assert.doesNotMatch(draw({ text: `${text}\n\n![again](out/d1.png)` }), /again/, 'a picture named again has its card');
});

test('past the cards a picture inside a link is its words, one in a shown document is a link too, and its name and address are safe', t => {
  const { draw } = view(t), first = pictures(8).join(' ');
  assert.match(draw({ text: `${first} [![构建 <b>](b.png)](https://a.com)` }), /<a href="https:\/\/a\.com">构建 &lt;b&gt;<\/a>/);
  assert.match(draw({ text: `${first}\n\n~~~md\n![图](doc.png)\n~~~` }), /reading-code-doc"><p><a href="doc\.png">图<\/a>/);
  assert.match(draw({ text: `${first} ![](C:\\out\\.x\\a&b.png)` }), /<a href="C:%5Cout%5C\.x%5Ca&amp;b\.png">C:\\out\\\.x\\a&amp;b\.png<\/a>/);
  assert.match(draw({ text: `${first} ![引用图][p]\n\n[p]: ref.png` }), /<a href="ref\.png">引用图<\/a>/);
});

test('where no cards are drawn every picture is a link by its words', t => {
  const { draw } = view(t);
  assert.match(draw({ text: '看 ![流程](out/d1.png)', cards: false }), /<a [^>]*>流程<\/a>/);
  assert.doesNotMatch(draw({ text: '看 ![流程](out/d1.png)' }), /<a |流程/);
});

test('links for pictures wait for a selection in the reply as its opening does', t => {
  const { page, draw, select, tell } = view(t), text = `${pictures(8).join(' ')}\n\n看 ![九](d9.png) 这张`;
  draw({ text, growing: true });
  const words = page.children[1].childNodes[0];
  select(true); draw({ text, growing: false });
  assert.equal(words.data, '看  这张');
  select(false);
  assert.match(tell('selectionchange'), /看 <a href="d9\.png">九<\/a> 这张/);
});

test('a part of a reply counts its pictures by the whole of it, and none while the reply is still written', t => {
  const { draw } = view(t), whole = pictures(9).join('\n\n'), text = '![流程 9](out/d9.png)';
  assert.match(draw({ text, whole }), /<a href="out\/d9\.png">流程 9<\/a>/);
  assert.doesNotMatch(draw({ text, whole: '' }), /<a /);
});

test('a picture whose card could not be made is a link by its words once the card says so, and in its own message alone', t => {
  const { page, draw } = view(t), message = new Node('div'), other = new Node('div'), props = { text: '看 ![一](out/d1.png) 和 ![二](out/d2.png)' };
  message.append(page);
  const before = draw(props);
  assert.doesNotMatch(before, /<a /);
  tellMissing(other, new Set(['out/d1.png']));
  assert.equal(draw(props), before);
  const undo = tellMissing(message, new Set(['out/d2.png']));
  assert.match(draw(props), /^<p>看  和 <a href="out\/d2\.png">二<\/a><\/p>/);
  undo();
  assert.equal(draw(props), before);
});

test('a grown reply takes the link in where the picture was, each one its card reports later too, and not under a selection', t => {
  const { page, draw, select, tell, heard } = view(t), message = new Node('div'), text = '看 ![一](d1.png) 这张\n\n还有 ![二](d2.png)';
  message.append(page);
  draw({ text, growing: true }); draw({ text, growing: false });
  const [first] = page.children;
  const undo = tellMissing(message, new Set(['d1.png']));
  assert.match(draw({ text, growing: false }), /看 <a href="d1\.png">一<\/a> 这张/);
  assert.equal(page.children[0], first);
  select(true); undo(); tellMissing(message, new Set(['d1.png', 'd2.png']));
  assert.doesNotMatch(draw({ text, growing: false }), /二/);
  select(false);
  assert.match(tell('selectionchange'), /一<\/a>.*还有 <a href="d2\.png">二<\/a>/s);
  assert.equal(heard.size, 0);
});
