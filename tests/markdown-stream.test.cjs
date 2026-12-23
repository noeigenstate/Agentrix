const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const jsx = require('react/jsx-runtime');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
const { mayContainMath } = require('../src/features/reading/markdown-math.ts');

// A streaming reply as the reading view lays it out (Markdown.tsx), with the window's DOM stood in: the sanitizer and the paths pass
// HTML through, and the reply's box is `reply`, which a test may give code blocks.
const noop = () => {};
const stands = parse => ({
  dompurify: { __esModule: true, default: () => ({ sanitize: html => html, isSupported: true }) }, './markdown-escape': { readingMarked: { parse } },
  './markdown-math-sanitize.ts': { allowReadingMath: noop, mathDisplayClass: 'math-display', mathSourceAttribute: 'data-math', readingMathAttributes: [] },
  './i18n': { t: text => text, currentLanguage: () => 'zh' }, './reading-paths': { FILE_POSITION: /^$/, markReadingPaths: noop }, './PathText': { PathText: noop },
  './owner-mention.ts': { ownerAskParts: () => null }, './themes.ts': { subscribeTheme: () => noop }, './diagram-guard.ts': { SHOWN: 3 },
  './markdown-diagram.ts': { drawDiagrams: noop, hasDiagrams: () => false, keepFont: noop, leaveDiagrams: noop },
  './reply-lead.ts': { leadText: () => null, placeLead: noop },
});
function markdownView(t, { parse = text => `<p>${text}</p>`, long = () => null, reply = { querySelectorAll: () => [] }, stand = {},
  document = { createElement: () => ({ innerHTML: '', querySelectorAll: () => [] }) } } = {}) {
  const observers = [];
  reply.addEventListener ??= noop; reply.removeEventListener ??= noop;
  stubGlobals(t, { window: {}, document,
    MutationObserver: class { constructor(seen) { observers.push(seen); } observe() {} disconnect() {} } });
  const runtime = Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (type, props, key) => {
    if (props.className === 'reading-markdown') { reply.html = props.dangerouslySetInnerHTML.__html; props.ref.current = reply; }
    return jsx[name](type, props, key);
  }]));
  const view = hookHarness('src/features/reading/Markdown.tsx', { ...stands(parse), 'react/jsx-runtime': runtime,
    './useLongMarkdown': { QUICK: 40, DOCUMENTS: { language: /^md$/, limit: 100 }, parsedDocument: noop, useLongMarkdown: (...args) => long(...args) }, ...stand });
  t.after(() => view.dispose());
  const exported = view.load('src/features/reading/Markdown.tsx');
  // The reply's own box: the element Markdown hands its text to, drawn in the same render.
  exported.Laid = props => { const text = exported.Markdown(props); return text.type(text.props); };
  return { draw: props => view.render('Laid', props).result, exported, observers, load: view.load };
}
const shown = element => element.props.className === 'reading-markdown' ? element.props.dangerouslySetInnerHTML.__html : `plain: ${element.props.children.props.text}`;

const REPLY = [
  '# 结果', '', '改好了 **三处**，==全部通过==，成本 $5 和 $10。', '第二行紧跟着。', '', '- 第一项', '- 第二项', '  - 嵌套', '- [ ] 待办', '',
  '- 松散一', '', '- 松散二', '', '  续在第二项', '', '继续的段落。', '', '1. 一', '2. 二', '', '3) 三', '', '| 列 | 值 |', '|---|---:|', '| a | 1 |', '',
  '| 新表 |', '', '> [!NOTE]', '> 提示内容', '', '> 普通引用', '懒惰续行', '', '```js', 'const a = 1;', '', 'const b = 2;', '```', '',
  '~~~~md', '# 文档', '', '```', 'inner', '```', '~~~~~', '', '    缩进代码', '', '    更多缩进', '', '标题', '===', '', '---', '', '***', '',
  '尾段 `$HOME` 和 [链接](a.md)。', '', '```mermaid', 'flowchart LR', '  A --> B', '```', '', '- 列表后', '', '    缩进续', '', '段落', '', '```', '未闭合', '', '里面',
].join('\n');
const HTML_REPLY = '开头\n\n<details>\n\n内容\n\n</details>\n\n<!--\n\n注释里\n\n-->\n\n尾段\n\n- <!--\n\n跟着';
const LINKED = '先用 [说明][doc] 和 [doc]。\n\n- 列表\n\n后文\n\n[doc]: https://example.com/doc\n\n再一段';
const FORMULA = '先说 $5 和 $10。\n\n然后\n\n$$\nx^2\n\n+ y\n$$\n\n以及 $x$ 的值';

// Formulas over blank lines, after words, in lists, quotes and tables, never closed, and brackets that are none; code that only looks like a link's definition.
const FORMULAS = [
  '推导：\n$$\na\n\n= b\n$$\n\n后文\n\n\\[\nx\n\ny\n\\]\n\n再后文 $$z$$ 完\n\n一段',
  '1. 步骤\n\n   $$\n   x\n   $$\n\n2. 再来\n$$\ny\n$$\n\n段落\n\n$$\nz\n\nw\n$$\n\n尾',
  '- 项\n$$\nx\n\ny\n$$\n\n段\n\n$$q$$\n\n尾',
  '句中 $$\nx\n$$\n\n段\n\n$$\ny\n\nz\n$$\n\n尾', '| a |\n|---|\n| b |\n$$\nx\n\ny\n$$\n\n尾', '> 引\n$$\nx\n\ny\n$$\n\n尾\n\n段',
  '\\[草稿] 不是公式\n\n段落\n\n后来 \\] 才闭合\n\n尾', '$$\n没有闭合\n\n```\n$$\n```\n\n段落\n\n尾', '\\[!NOTE] 标记\n\n段落\n\n$$x$$ 和 $$y\n\nz$$\n\n尾',
  '$$\na\n```a`b\n\n段落\n\n$$\n\ny\n\nz\n$$\n\n尾',
];
const CODE = '看代码 `arr[0]: 1`\n\n```ts\n[key]: value,\narr[0]: 1\n```\n\n段落 $x$ 与 $5\n\n尾段';
const QUOTED = '先用 [说明][doc]\n\n段落\n\n<b>\n\n段落\n\n> [doc]: https://example.com\n\n尾';
// Backticks with another backtick after them open no fence; tildes with tildes after them do, and hold what only looks like a definition.
const NO_FENCE = '先用 [说明][doc]\n\n```a`b\n\n段落\n\n[doc]: https://example.com\n\n尾';
const TILDES = '段落\n\n~~~a~b`c\n[doc]: x\n\n里面\n~~~\n\n```js\n[doc]: x\n```~`\n\n尾';

// A growing reply laid out by its blocks, each parsed once.
function byBlocks(exported, parse) {
  const split = exported.growingBlocks(), done = new Map();
  return (text, softBreaks) => {
    const { pieces, tail } = split(text, String(softBreaks)), breaks = !softBreaks;
    for (const piece of pieces) if (!done.has(piece)) done.set(piece, parse(piece.text, { breaks }));
    return pieces.map(piece => done.get(piece)).join('') + parse(tail, { breaks });
  };
}
// The layout of a growing reply, as the reading view runs it while the reply streams in: steps of 1 to 7 characters.
function stream(t, text, softBreaks, check) {
  const layOut = byBlocks(markdownView(t).exported, (part, options) => readingMarked.parse(part, options));
  for (let end = 0, step = 0; end < text.length;) {
    end = Math.min(text.length, end + 1 + step++ % 7);
    check(layOut(text.slice(0, end), softBreaks), text.slice(0, end));
  }
}

test('a growing reply parsed by its blocks gives byte for byte what parsing it whole gives, across lists, tables, fences, quotes, HTML and links', t => {
  for (const [text, softBreaks] of [[REPLY, false], [REPLY, true], [HTML_REPLY, false], [LINKED, false], [FORMULA, false],
    [CODE, false], [QUOTED, false], [NO_FENCE, false], [TILDES, false], ...FORMULAS.map(text => [text, false])]) {
    stream(t, text, softBreaks, (laid, prefix) => assert.equal(laid, readingMarked.parse(prefix, { breaks: !softBreaks }), JSON.stringify(prefix.slice(-40))));
  }
});

test('streaming a 3900-character reply in 30 layouts parses its settled blocks once, not the whole reply each time', t => {
  const section = index => `## 第 ${index} 部分\n\n这一段说明第 ${index} 处改动的原因和影响，**重点**在于保持行为不变。\n\n- 改了 \`src/a${index}.ts\`\n- 测试通过\n\n`
    + `| 项 | 结果 |\n|---|---|\n| ${index} | 通过 |\n\n\`\`\`ts\nconst value${index} = ${index};\n\`\`\`\n\n`;
  let text = '';
  for (let index = 1; text.length < 3900; index++) text += section(index);
  text = text.slice(0, 3900);
  let parsed = 0, growingMs = 0, wholeMs = 0, lastGrowing = 0, lastWhole = 0;
  const layOut = byBlocks(markdownView(t).exported, (part, options) => { parsed += part.length; return readingMarked.parse(part, options); });
  for (let beat = 1; beat <= 30; beat++) {
    const prefix = text.slice(0, Math.round(text.length * beat / 30));
    let start = performance.now();
    const laid = layOut(prefix, false);
    growingMs += lastGrowing = performance.now() - start;
    start = performance.now();
    assert.equal(laid, readingMarked.parse(prefix, { breaks: true }));
    wholeMs += lastWhole = performance.now() - start;
  }
  const whole = Array.from({ length: 30 }, (_, beat) => Math.round(text.length * (beat + 1) / 30)).reduce((sum, length) => sum + length, 0);
  t.diagnostic(`whole: ${whole} characters, ${wholeMs.toFixed(1)} ms (last ${lastWhole.toFixed(2)} ms); `
    + `by blocks: ${parsed} characters, ${growingMs.toFixed(1)} ms (last ${lastGrowing.toFixed(2)} ms)`);
  assert.ok(parsed * 5 < whole, `${parsed} characters parsed against ${whole}`);
});

test('formulas and code like arr[0]: leave blocks settled; only a line that defines a link lays the whole reply out again', t => {
  const { exported } = markdownView(t), settled = text => exported.growingBlocks()(text, '').pieces.map(piece => piece.text).join('');
  assert.equal(settled(CODE), CODE.slice(0, CODE.indexOf('尾段')));
  assert.equal(settled(FORMULA), FORMULA.slice(0, FORMULA.indexOf('以及')), 'a formula with a blank line in it is one block');
  assert.equal(settled(FORMULAS[0]), FORMULAS[0].slice(0, FORMULAS[0].indexOf('一段')));
  assert.equal(settled('段落\n\n$$\nx\n\n还在公式里'), '段落\n\n', 'nothing inside an open formula is settled');
  assert.equal(settled(LINKED), '');
  assert.equal(settled(NO_FENCE), '');
  assert.equal(settled(TILDES), TILDES.slice(0, -1));
});

test('while a reply grows, a last line that would read as something else for a moment waits; once it ends every word is laid out', t => {
  const { exported } = markdownView(t);
  const tail = (text, growing) => {
    const { pieces, tail: last } = exported.growingBlocks()(text, '', growing);
    return pieces.map(piece => piece.text).join('') + last;
  };
  const code = '```js\nconst a = 1;\n', table = '说明：\n| 列 | 值 |\n';
  for (const [text, shows] of [['说明：\n-', '说明：\n'], ['说明：\n--', '说明：\n'], ['说明：\n=', '说明：\n'],
    ['- 说明\n  -', '- 说明\n'], ['> 说明\n> -', '> 说明\n'],
    [`${code}\``, code], [`${code}\`\``, code], ['段落\n``', '段落\n'], ['说明：\n| 列', '说明：\n'],
    [table, '说明：\n'], [`${table}|--`, '说明：\n'], [`${table}|---|`, '说明：\n']]) {
    assert.equal(tail(text, true), shows, JSON.stringify(text));
    assert.equal(tail(text, false), text);
  }
  for (const text of ['说明：\n- 一', '说明：\n---\n', `${code}-`, `${code}| a`, `${code}\`\`\``, `${table}|---|---|`, `${table}|---|---|\n| a`, '| 不是表格\n第二行', '`a`']) {
    assert.equal(tail(text, true), text, JSON.stringify(text));
  }
});

// As much of the page's DOM as a reply is laid out with: elements parsed from well-formed HTML, found by tag, class or attribute.
class Node {
  constructor(tag, attributes = '', text = '') {
    this.nodeType = tag ? 1 : 3; this.tagName = tag.toUpperCase(); this.attributes = attributes; this.nodeValue = text; this.childNodes = []; this.style = {}; this.dataset = {};
  }
  get className() { return / class="([^"]*)"/.exec(this.attributes)?.[1] ?? ''; }
  set className(name) { this.setAttribute('class', name); }
  get classList() { return { contains: name => this.className.split(' ').includes(name), add: name => { this.className = `${this.className} ${name}`.trim(); },
    remove: (...names) => { this.className = this.className.split(' ').filter(name => !names.includes(name)).join(' '); },
    toggle: (name, on) => { this.classList.remove(name); if (on) this.classList.add(name); } }; }
  get parentElement() { return this.parent ?? null; }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
  getAttribute(name) { return new RegExp(` ${name}="([^"]*)"`).exec(this.attributes)?.[1] ?? null; }
  setAttribute(name, value) { this.attributes = this.attributes.replace(new RegExp(` ${name}(="[^"]*")?(?= |$)`), '') + ` ${name}="${value}"`; }
  getAttributeNames() { return [...this.attributes.matchAll(/ ([\w-]+)(?==|$| )/g)].map(([, name]) => name); }
  removeAttribute(name) { this.attributes = this.attributes.replace(new RegExp(` ${name}(="[^"]*")?(?= |$)`), ''); }
  get nodeName() { return this.tagName || '#text'; }
  get data() { return this.nodeValue; }
  replaceData(at, count, text) { this.nodeValue = this.nodeValue.slice(0, at) + text + this.nodeValue.slice(at + count); }
  isEqualNode(other) { return this.nodeName === other.nodeName && (this.outerHTML ?? this.nodeValue) === (other.outerHTML ?? other.nodeValue); }
  get firstElementChild() { return this.childNodes.find(node => node.nodeType === 1) ?? null; }
  get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map(node => node.textContent).join(''); }
  set textContent(text) { this.replaceChildren(new Node('', '', text)); }
  get outerHTML() { return this.nodeType === 3 ? undefined : `<${this.tagName.toLowerCase()}${this.attributes}>${this.innerHTML}</${this.tagName.toLowerCase()}>`; }
  get innerHTML() { return this.childNodes.map(node => node.outerHTML ?? node.nodeValue).join(''); }
  set innerHTML(html) {
    const open = [this]; this.replaceChildren();
    for (const [, close, tag, attributes, text] of html.matchAll(/<(\/?)(\w+)([^>]*)>|([^<]+)/g)) {
      if (close) { if (tag !== 'br') open.pop(); continue; }
      const node = new Node(tag ?? '', attributes, text); open.at(-1).append(node);
      if (tag && !/^(?:br|hr|input)$/.test(tag)) open.push(node);
    }
  }
  remove() { const siblings = this.parent?.childNodes; siblings?.splice(siblings.indexOf(this), 1); this.parent = null; }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.childNodes.push(node); } }
  before(node) { node.remove(); this.parent.childNodes.splice(this.parent.childNodes.indexOf(this), 0, node); node.parent = this.parent; }
  insertBefore(node, next) { next.before(node); }
  replaceChildren(...nodes) { for (const node of [...this.childNodes]) node.remove(); this.append(...nodes); }
  replaceWith(node) { const { parent } = this, at = parent.childNodes.indexOf(this); node.remove(); parent.childNodes[at] = node; node.parent = parent; this.parent = null; }
  matches(selector) {
    return selector.split(', ').some(one => one[0] === '.' ? this.classList.contains(one.slice(1))
      : one[0] === '[' ? new RegExp(` ${one.slice(1, -1)}\\b`).test(this.attributes) : this.tagName === one.toUpperCase());
  }
  querySelectorAll(selector) {
    if (selector.startsWith(':scope > ')) return this.childNodes.filter(node => node.nodeType === 1 && node.matches(selector.slice(9)));
    return this.childNodes.flatMap(node => node.nodeType === 1 ? [...node.matches(selector) ? [node] : [], ...node.querySelectorAll(selector)] : []);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  get rows() { return this.querySelectorAll('tr').map(row => ({ cells: row.querySelectorAll('th, td') })); }
}

test('a growing reply past the quick length keeps the very nodes of its settled blocks, and its last block grows in place with its scroll; copy buttons count on', t => {
  const reply = new Node('div'), listeners = {}, parsed = new Map(), asked = [];
  Object.assign(reply, { addEventListener: (type, run) => { listeners[type] = run; }, removeEventListener: noop });
  const parse = (part, options) => readingMarked.parse(part, options);
  const long = (text, short, softBreaks) => { if (short) return null; asked.push(text); return parsed.get(text) ?? null; };
  const { draw } = markdownView(t, { reply, parse, long, document: { createElement: tag => new Node(tag) }, stand: {
    './i18n': { t: (text, values) => text.replace('{n}', values?.n), currentLanguage: () => 'zh' },
    './useLongMarkdown': { QUICK: 80, DOCUMENTS: { language: /^md$/, limit: 100 }, parsedDocument: noop, parsedMarkdown: text => parsed.get(text), useLongMarkdown: long } } });
  let text = '';
  // Each beat is the text the pace lets through; a reply that has stopped growing is laid out at once.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const grow = more => { draw({ text: text += more, growing: true }); t.mock.timers.tick(200); draw({ text, growing: true }); };
  const same = () => assert.equal(reply.innerHTML, whole(text), 'the page reads as the whole reply laid out');
  const whole = source => { const fresh = markdownView(t, { parse, document: { createElement: tag => new Node(tag) }, stand: {
    './i18n': { t: (words, values) => words.replace('{n}', values?.n), currentLanguage: () => 'zh' },
    './useLongMarkdown': { QUICK: 1e6, DOCUMENTS: { language: /^md$/, limit: 100 }, useLongMarkdown: noop } } });
    return shown(fresh.draw({ text: source })); };
  grow('第一段文字。\n\n```js\nconst first = 1;\n```\n\n');
  grow('## 标题\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n');
  grow('第二段文字，足够长，让整条回复超过一次排完的长度，继续写下去。\n\n```js\nconst second = 2;\n');
  same();
  const last = reply.querySelectorAll('pre').at(-1), kept = reply.childNodes.slice(0, reply.childNodes.indexOf(last.parent)), copy = reply.querySelectorAll('[data-copy-code]')[0];
  assert.ok(text.length > 80 && kept.length > 6);
  listeners.scroll({ target: Object.assign(last, { scrollLeft: 64 }) });
  grow('const third = 3;\n');
  assert.ok(kept.every((node, index) => reply.childNodes[index] === node), 'every block above the last is the same node');
  assert.equal(reply.querySelectorAll('[data-copy-code]')[0], copy);
  const again = reply.querySelectorAll('pre').at(-1);
  assert.equal(again, last, 'the block being written stays the same element');
  assert.equal(again.scrollLeft, 64, 'and stands where the reader had scrolled it');
  assert.deepEqual(reply.querySelectorAll('[data-copy-code]').map(button => button.getAttribute('aria-label')), ['复制第 1 个代码块', '复制第 2 个代码块']);
  same();
  // A block longer than the quick length is the worker's: what was shown stays until it is there.
  const before = reply.innerHTML;
  grow(`const long = '${'x'.repeat(90)}';\n`);
  assert.equal(reply.innerHTML, before);
  assert.ok(asked.at(-1).startsWith('```js\nconst second') && !asked.at(-1).includes('第一段'), 'only the long block is asked for');
  parsed.set(asked.at(-1), parse(asked.at(-1), { breaks: true }));
  grow('');
  draw({ text: text += '```\n\n结尾。', growing: false });
  parsed.set(asked.at(-1), parse(asked.at(-1), { breaks: true }));
  draw({ text: `${text}完`, growing: false }); text += '完';
  assert.ok(kept.every((node, index) => reply.childNodes[index] === node), 'and stays it when the reply ends');
  same();
  grow('\n\n[x]: https://example.com\n');
  assert.equal(kept[0], reply.childNodes[0], 'a link defined late takes no node whose words it leaves as they were');
});

// A growing reply on the page, put there as Markdown does; show gives the nodes taken away and those put in.
function placing(t) {
  const reply = new Node('div'), parse = (part, options) => readingMarked.parse(part, options);
  const { exported } = markdownView(t, { reply, parse, document: { createElement: tag => new Node(tag) } });
  const placed = { box: null, nodes: [], count: 0, settled: 0 };
  // The page's HTML of a reply: each code block in its frame, as finish makes it.
  const laid = text => parse(text, { breaks: true }).replace(/<pre[^>]*>([^]*?)<\/pre>/g, (pre, code) => `<div class="reading-code"><div class="reading-code-bar"><span>${
    /language-(\w+)/.exec(code)?.[1] ?? ''}</span><button data-copy-code="" aria-label="1">复制</button></div>${pre}</div>`);
  return { reply, laid, show: text => exported.placeBlocks(reply, placed, { pieces: [], tail: laid(text) }) };
}

test('each word of a block being written goes into the block on the page: no element is put in or taken out for it, and the page reads as laid out whole', t => {
  for (const [start, more, selector] of [['一段**重点**文字', '继续写下去', 'p'], ['```ts\nconst a = 1;\n', 'const b = 2;\n', 'code'],
    ['- 一\n- 二', '还没写完', 'li'], ['| a | b |\n|---|---|\n| 1 | 2 |\n| 3', '4', 'td'], ['> 引用', '的话', 'blockquote']]) {
    const { reply, laid, show } = placing(t);
    show(start);
    const elements = reply.querySelectorAll('p, code, li, td, blockquote, strong, table, pre, div'), words = reply.querySelectorAll(selector).at(-1).childNodes.at(-1);
    const { gone, fresh } = show(start + more);
    assert.equal(reply.innerHTML, laid(start + more));
    assert.deepEqual([gone.length, fresh.length], [0, 0], start);
    assert.deepEqual(reply.querySelectorAll('p, code, li, td, blockquote, strong, table, pre, div'), elements);
    assert.ok(selector === 'blockquote' || reply.querySelectorAll(selector).at(-1).childNodes.at(-1) === words, 'the words the reader selected stay the same text');
  }
});

test('a reply streamed character by character reads at every step as the whole of it laid out, whatever its blocks turn into', t => {
  for (const text of [REPLY, HTML_REPLY, LINKED, CODE]) {
    const { reply, laid, show } = placing(t), plain = new Node('div');
    for (let end = 1; end <= text.length; end += 3) {
      show(text.slice(0, end)); plain.innerHTML = laid(text.slice(0, end));
      assert.equal(reply.innerHTML, plain.innerHTML, JSON.stringify(text.slice(Math.max(0, end - 30), end)));
    }
  }
});

test('a code block still being written keeps the reader’s source view and 已复制; a drawn diagram in the block being written stays drawn', t => {
  const { reply, show } = placing(t);
  show('- 图\n\n  ```mermaid\n  A\n  ```\n\n  ```ts\n  one\n');
  const [drawn, code] = reply.querySelectorAll('.reading-code'), copy = code.querySelector('[data-copy-code]'), picture = new Node('div', ' class="reading-diagram"');
  drawn.classList.add('is-document'); drawn.classList.add('is-diagram'); drawn.append(picture);
  code.classList.add('is-source'); copy.setAttribute('data-copied', 'true'); copy.textContent = '已复制';
  show('- 图\n\n  ```mermaid\n  A\n  ```\n\n  ```ts\n  one\n  two\n');
  const now = reply.querySelectorAll('.reading-code');
  assert.deepEqual([now[0] === drawn, picture.parent === drawn, now[1] === code, code.classList.contains('is-source'), copy.textContent], [true, true, true, true, '已复制']);
  assert.match(code.textContent, /two/);
});

// Markdown on the real useLongMarkdown, over a worker that answers when told to: each part asked for, in order, and the page it gives.
function longView(t) {
  const reply = new Node('div'), hook = {}, results = new Map(), pending = [], asked = [];
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const parse = (part, options) => readingMarked.parse(part, options);
  const view = markdownView(t, { reply, parse, document: { createElement: tag => new Node(tag) }, stand: { './useLongMarkdown': hook, './markdown-parse.ts': {
    DOCUMENTS: { language: /^md$/, limit: 100 }, parsedDocument: noop, parsedMarkdown: text => results.get(text), forgetMarkdown: text => results.delete(text),
    parseMarkdown: text => {
      let done; const promise = new Promise(resolve => { done = resolve; });
      asked.push(text); pending.push({ text, done, promise }); return promise;
    } } } });
  Object.assign(hook, view.load('src/features/reading/useLongMarkdown.ts'));
  const show = text => { view.draw({ text, growing: true }); t.mock.timers.tick(200); return view.draw({ text, growing: true }); };
  const answer = async fails => {
    const { text, done, promise } = pending.shift(), html = fails ? null : parse(text, { breaks: true });
    if (!fails) results.set(text, html);
    done(html); await promise;
  };
  return { reply, asked, pending, show, answer };
}
const LONG = [...'甲乙'].map(word => `${word.repeat(4200)}\n\n`);
for (const [name, text, parts] of [
  ['one long block and a short tail', `${LONG[0]}尾`, [LONG[0]]],
  ['a short opening, a long block and a short tail', `开头\n\n${LONG[0]}尾`, [LONG[0]]],
  ['two long blocks and a short tail', `${LONG.join('')}尾`, LONG],
  ['a long block and a long tail', LONG[0] + LONG[1].trim(), [LONG[0], LONG[1].trim()]],
  ['a link defined after backticks that open no fence', `[说明][doc]\n\n\`\`\`a\`b\n\n${LONG[0]}[doc]: https://example.com\n`, null],
]) test(`a growing reply is laid out once the worker has its long parts, with nothing else changing: ${name}`, async t => {
  const { reply, asked, pending, show, answer } = longView(t);
  assert.match(shown(show(text)), /^plain: /);
  for (const _ of parts ?? [text]) { await answer(); show(text); }
  assert.equal(reply.innerHTML, readingMarked.parse(text, { breaks: true }));
  assert.deepEqual([asked, pending.length], [parts ?? [text], 0], 'each long part is asked for once');
  if (!text.endsWith('尾')) return;
  const settled = reply.childNodes.slice(0, -2);
  show(`${text}巴`);
  assert.equal(reply.innerHTML, readingMarked.parse(`${text}巴`, { breaks: true }));
  assert.ok(settled.length && settled.every((node, index) => reply.childNodes[index] === node), 'its settled blocks stay the same nodes');
  assert.equal(asked.length, parts.length);
});

test('a long settled block that cannot be parsed shows the reply plain, and is not asked for again as the reply grows', async t => {
  const { asked, show, answer } = longView(t), text = `${LONG.join('')}尾`;
  show(text); await answer(); show(text); await answer(true);
  for (const more of ['', '巴', '巴在这里']) assert.equal(shown(show(text + more)), `plain: ${text}${more}`);
  assert.deepEqual(asked, LONG);
});

test('a reply laid out by its blocks marks no more than 2000 paths in all, the short names past them written out again', t => {
  const mark = root => root.querySelectorAll('code').forEach(code => {
    code.setAttribute('data-reading-path', ''); code.classList.add('reading-path-short'); code.title = `src/${code.textContent}\n提示`;
  });
  const replaceWith = Node.prototype.replaceWith;
  t.after(() => { Node.prototype.replaceWith = replaceWith; });
  Node.prototype.replaceWith = function (node) { replaceWith.call(this, typeof node === 'string' ? new Node('', '', node) : node); };
  const { draw } = markdownView(t, { parse: (part, options) => readingMarked.parse(part, options), document: { createElement: tag => new Node(tag) }, stand: {
    './reading-paths': { FILE_POSITION: /^$/, markReadingPaths: mark }, './useLongMarkdown': { QUICK: 9000, DOCUMENTS: { language: /^md$/, limit: 100 }, useLongMarkdown: noop } } });
  const html = shown(draw({ text: `${'`a` '.repeat(1500)}\n\n${'`b` '.repeat(700)}`, paths: 'short' }));
  assert.equal(html.match(/data-reading-path/g).length, 2000);
  assert.equal(html.match(/src\/b/g).length, 200);
});

test('a reply crossing into the worker keeps what it showed until the long version is ready; only one never laid out shows plain', t => {
  let long = null;
  const { draw } = markdownView(t, { long: () => long });
  assert.equal(shown(draw({ text: 'short words' })), '<p>short words</p>');
  const longer = 'short words, and now more than forty characters';
  assert.equal(shown(draw({ text: longer })), '<p>short words</p>', 'the quick version stays while the worker parses');
  long = '<p>long html</p>';
  assert.equal(shown(draw({ text: longer })), '<p>long html</p>');
  long = null;
  assert.equal(shown(draw({ text: `${longer}!` })), '<p>long html</p>', 'and the long one while a newer one is parsed');
  long = false;
  assert.equal(shown(draw({ text: `${longer}!` })), `plain: ${longer}!`, 'a latest text that cannot be parsed shows plain, every word of it');
  const fresh = markdownView(t, { long: () => null });
  assert.equal(shown(fresh.draw({ text: longer })), `plain: ${longer}`);
});

test('the long parse keeps the version before when one a newer text replaced fails, shows plain when the latest fails, and parses again when shown again', async t => {
  const pending = [], effects = [];
  const parses = { parsedMarkdown: noop, forgetMarkdown: noop, parseMarkdown: text => {
    let resolve; const promise = new Promise(done => { resolve = done; }); pending.push({ text, resolve, promise }); return promise;
  } };
  // The pump awaited the parse before the test did, so once the test's await returns the pump has dealt with the answer.
  const answer = async (index, html) => { pending[index].resolve(html); await pending[index].promise; };
  const h = hookHarness('src/features/reading/useLongMarkdown.ts', { './markdown-parse.ts': parses });
  t.after(() => h.dispose());
  const [v1, v2, v3] = [1, 2, 3].map(count => 'long '.repeat(1000) + '!'.repeat(count));
  h.render('useLongMarkdown', v1, false);
  await answer(0, 'v1 html');
  assert.equal(h.render('useLongMarkdown', v2, false).result, 'v1 html');
  h.render('useLongMarkdown', v3, false);
  await answer(1, null);
  assert.deepEqual([h.render('useLongMarkdown', v3, false).result, pending.at(-1).text], ['v1 html', v3], 'v2 failed with v3 waiting: v1 stays and v3 is parsed');
  await answer(2, null);
  assert.equal(h.render('useLongMarkdown', v3, false).result, false, 'the latest failed: plain');
  // React mounts a view twice in development (effects, their cleanups, effects again): the parse it began still lands.
  const strict = hookHarness('src/features/reading/useLongMarkdown.ts', { './markdown-parse.ts': parses }, { useEffect: run => { effects.push(run); } });
  strict.render('useLongMarkdown', v1, false);
  const cleanups = effects.map(run => run());
  cleanups.reverse().forEach(cleanup => cleanup?.()); effects.forEach(run => run());
  await answer(pending.length - 1, 'again');
  assert.equal(strict.render('useLongMarkdown', v1, false).result, 'again');
});

test('a worker that fails or takes too long gives null at once or at its time, and the text is parsed again when asked again; a document comes with its reply', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replies = [], requests = [], self = { postMessage: reply => replies.push(reply) };
  stubGlobals(t, { self });
  require('../src/features/reading/markdown.worker.ts');
  let mode = 'error', terminated = 0;
  stubGlobals(t, { Worker: class {
    postMessage(data) {
      requests.push(data);
      if (mode === 'error') queueMicrotask(() => this.onerror(new Error('script failed')));
      if (mode === 'answer') { self.onmessage({ data }); const reply = replies.pop(); queueMicrotask(() => this.onmessage({ data: reply })); }
    }
    terminate() { terminated++; }
  } });
  const { parseMarkdown, parsedMarkdown, parsedDocument } = require('../src/features/reading/markdown-parse.ts');
  const doc = '# 草稿\n\n<b>"它"</b> & \'引号\'\n\n- 一\n';
  const text = `${'词 '.repeat(2100)}\n\n\`\`\`markdown\n${doc}\`\`\`\n\n\`\`\`js\nconst a = '<b>';\n\`\`\``;
  assert.equal(await parseMarkdown(text), null, 'a failing worker ends the parse without waiting for the timeout');
  assert.equal(parsedMarkdown(text), undefined, 'and the failure is not kept');
  mode = 'silent';
  const late = parseMarkdown(text);
  t.mock.timers.tick(2000);
  assert.equal(await late, null);
  assert.equal(parsedMarkdown(text), undefined);
  assert.equal(terminated, 2);
  mode = 'answer';
  assert.equal(await parseMarkdown(text), readingMarked.parse(text, { breaks: true }));
  assert.equal(requests.length, 3, 'each time asked again, the worker parsed again');
  assert.equal(parsedDocument(doc), readingMarked.parse(doc, undefined, false), 'the worker parsed the document as the window would, keyed by its source');
  assert.equal(parsedDocument("const a = '<b>';\n"), undefined, 'and no other code block');
});

test('the reader’s source view and a copy button still saying it copied survive the reply being laid out again, and the source button tells it is pressed', t => {
  const attributes = () => { const set = new Map(); return { set, setAttribute: (name, value) => set.set(name, value), getAttribute: name => set.get(name) }; };
  const button = () => ({ textContent: '', ...attributes() });
  const frame = () => {
    const classes = new Set(), parts = { '[data-code-source]': button(), '[data-copy-code]': button() };
    const box = { classList: { add: name => classes.add(name), contains: name => classes.has(name) }, querySelector: selector => parts[selector] };
    parts['[data-copy-code]'].replaceWith = other => { parts['[data-copy-code]'] = other; };
    return box;
  };
  // The reply's box makes its code blocks anew whenever its HTML changes, as the page does.
  let frames = [], html;
  const reply = { querySelectorAll: () => { if (reply.html !== html) { html = reply.html; frames = (html.match(/CODE/g) ?? []).map(frame); } return frames; } };
  const { draw, observers } = markdownView(t, { reply });
  draw({ text: 'CODE CODE' });
  const [first, second] = frames, copied = first.querySelector('[data-copy-code]');
  // The feed's clicks: the second block shows its source, the first block's copy button says it copied.
  second.classList.add('is-source'); second.querySelector('[data-code-source]').textContent = '预览';
  copied.setAttribute('data-copied', 'true'); copied.textContent = '已复制';
  observers.at(-1)();
  assert.equal(second.querySelector('[data-code-source]').getAttribute('aria-pressed'), 'true');
  assert.equal(first.querySelector('[data-code-source]').getAttribute('aria-pressed'), 'false');
  draw({ text: 'CODE CODE and more' });
  assert.notEqual(frames[1], second, 'the blocks are new');
  assert.equal(frames[1].classList.contains('is-source'), true);
  assert.deepEqual([frames[1].querySelector('[data-code-source]').textContent, frames[1].querySelector('[data-code-source]').getAttribute('aria-pressed')], ['预览', 'true']);
  assert.equal(frames[0].querySelector('[data-copy-code]'), copied, 'the copy button itself is back, its timer and its words with it');
  assert.equal(frames[0].classList.contains('is-source'), false);
});

// A reply on the page with its long code: each block's place in the window (a block `at` 100 to 200 is in view), and what of it is selected.
const lines = (count, name) => `\`\`\`ts\n${Array.from({ length: count }, (_, row) => `${name}${row}`).join('\n')}\n\`\`\`\n\n`;
function foldingView(t, stand = {}) {
  const reply = new Node('div'), page = { at: {}, selected: '', reads: 0 };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  stubGlobals(t, { innerHeight: 1000, getSelection: () => ({ isCollapsed: !page.selected, containsNode: frame => frame.textContent.includes(page.selected) }) });
  Node.prototype.getBoundingClientRect = function () { page.reads++; const top = page.at[/([a-z])0/.exec(this.textContent)[1]] ?? 5000; return { top, bottom: top + 100 }; };
  t.after(() => { delete Node.prototype.getBoundingClientRect; });
  const view = markdownView(t, { reply, parse: (part, options) => readingMarked.parse(part, options), document: { createElement: tag => new Node(tag) }, stand: {
    './i18n': { t: (text, values) => text.replace(/\{(\w+)\}/, (_, key) => values?.[key]), currentLanguage: () => 'zh' }, './code-paint.ts': {
      codeLanguage: code => /language-(\w+)/.exec(code?.attributes)?.[1] ?? '', replyPainter: () => ({ paint: noop, look: noop, clear: noop }) },
    './useLongMarkdown': { QUICK: 1e6, DOCUMENTS: { language: /^md$/, limit: 1e6 }, parsedDocument: noop, parsedMarkdown: noop, useLongMarkdown: () => null }, ...stand } });
  const { draw } = view;
  const buttons = () => reply.querySelectorAll('.reading-code').map(frame => {
    const more = frame.querySelector('[data-code-more]');
    return more && `${frame.classList.contains('is-folded')} ${more.getAttribute('aria-expanded')} ${more.textContent}`;
  });
  const write = text => { draw({ text, growing: true }); t.mock.timers.tick(200); draw({ text, growing: true }); };
  return { reply, page, draw, write, buttons, observers: view.observers };
}
const SHUT = count => `true false 展开其余 ${count} 行`, OPEN = 'false true 收起';

test('nothing folds while a reply is written; as it ends long blocks fold once, but those in view or with selected words, in one reading of the page', t => {
  const { reply, page, draw, write, buttons } = foldingView(t), text = `开头\n\n${lines(20, 'a')}${lines(13, 'b')}${lines(12, 'c')}${lines(30, 'd')}结尾`;
  write(text);
  assert.deepEqual([buttons(), page.reads], [[null, null, null, null], 0]);
  const frames = reply.querySelectorAll('.reading-code');
  Object.assign(page, { at: { a: -900, b: 300, d: 3000 }, selected: 'd3' });
  draw({ text, growing: false });
  assert.deepEqual(buttons(), [SHUT(12), OPEN, null, OPEN], 'above the view; in view; short; selected');
  assert.deepEqual([page.reads, reply.querySelectorAll('.reading-code').every((frame, index) => frame === frames[index])], [3, true], 'each long block is read once, and stays');
  assert.equal(reply.querySelectorAll('pre')[0].textContent.trim().split('\n').length, 20, 'a folded block still holds all of its code to copy');
  draw({ text: `${text}。`, growing: false });
  assert.deepEqual([buttons(), page.reads], [[SHUT(12), OPEN, null, OPEN], 3], 'laid out again, it is folded as it was and the page is not read');
  write(`${text}。还有`);
  assert.deepEqual(buttons(), [null, null, null, null], 'written on, it shows all of its code again');
});

test('a reply already written folds its long blocks at once, without reading the page; a document and a diagram never fold, and a press opens and shuts one for good', t => {
  const parts = [lines(13, 'a'), lines(13, 'b').replace('ts', 'md'), `${lines(13, 'c').replace('ts', 'mermaid')}`, lines(12, 'd')], { reply, page, draw, buttons, observers } = foldingView(t);
  const drawn = draw({ text: parts.join('') });
  // The page is written by React for a reply that never grew; here the test writes it, so the layout is run again on it.
  reply.innerHTML = reply.html; draw({ text: `${parts.join('')}x` });
  assert.deepEqual([buttons(), page.reads], [[SHUT(5), null, null, null], 0]);
  const more = reply.querySelector('[data-code-more]');
  drawn.props.onClick({ target: more }); observers.at(-1)();
  assert.equal(buttons()[0], OPEN);
  reply.innerHTML = reply.html; draw({ text: `${parts.join('')}xy` });
  assert.notEqual(reply.querySelector('[data-code-more]'), more, 'the blocks are new');
  assert.equal(buttons()[0], OPEN, 'and the reader’s choice is back on them');
  drawn.props.onClick({ target: reply.querySelector('[data-code-more]') });
  assert.equal(buttons()[0], SHUT(5));
  assert.doesNotThrow(() => drawn.props.onClick({ target: reply }));
});

test('an answer is led by its conclusion once it is written, taken back before each layout, and only the paragraph it splits is touched', t => {
  const calls = [], facts = '3 项检查通过', [first, rest] = ['结论。', '后文。'];
  let row;
  const { reply, draw, write } = foldingView(t, { './reply-lead.ts': {
    leadText: text => { calls.push('text'); return text.startsWith('短') ? null : text.replace(first, `${first}\n\n`); },
    placeLead: (box, given) => { assert.equal(box, reply); if (given) row = given; calls.push(given ? facts : given); } } });
  const after = `\n\n## 小节\n\n${lines(3, 'a')}`;
  draw({ text: first + rest + after, growing: true, lead: facts }); write(first + rest + after);
  assert.deepEqual(calls, [], 'not while it is written');
  const kept = reply.childNodes.slice(1);
  const led = draw({ text: first + rest + after, growing: false, lead: facts }).props.children[1], placed = row;
  assert.deepEqual([calls, led.children, led.containerInfo === row, row.className], [['text', facts], facts, true, 'reading-proof'], 'the tags are drawn into the row');
  assert.deepEqual(reply.querySelectorAll('p').map(node => node.textContent), [first, rest]);
  assert.ok(kept.every(node => reply.childNodes.includes(node)), 'the heading and the code under it stay the very nodes they were');
  draw({ text: `${first}${rest}还有。${after}`, growing: false, lead: facts });
  assert.deepEqual([calls.slice(2), row], [['text', undefined, facts], placed], 'taken back, laid out, and the same row put on again');
  const short = draw({ text: `短${after}`, growing: false, lead: facts }).props.children[1];
  assert.deepEqual(calls.slice(5), ['text', undefined], 'no conclusion to lead with');
  assert.deepEqual([short.props.className, short.props.children], ['reading-proof', facts], 'its tags stand under its words');
  assert.equal(draw({ text: `短${after}`, growing: false, lead: null }).props.className, 'reading-markdown', 'no tags, no row');
  draw({ text: `${first}${rest}`, growing: false });
  assert.equal(calls.length, 7, 'without lead nothing more of it is asked');
});

test('a cell that is one state or one name in code and nothing else is marked whole; a sentence, or words beside it, is not', t => {
  const { draw, reply } = foldingView(t), cells = ['++已通过++', '`a.ts`', '看 `a.ts`', '++已通过++ 三次', '!!这是一整句很长很长的说明，不是一个状态!!', '普通'];
  draw({ text: `| a |\n|---|\n${cells.map(cell => `| ${cell} |`).join('\n')}` });
  reply.innerHTML = reply.html;
  assert.deepEqual(reply.querySelectorAll('td').map(cell => cell.classList.contains('is-whole')), [true, true, false, false, false, false]);
});

test('an answer that stops growing is laid out in the render that tells it so, with no render of its own after', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  stubGlobals(t, { window: {} });
  const view = hookHarness('src/features/reading/Markdown.tsx', { ...stands(text => text), './useLongMarkdown': { QUICK: 1e6, useLongMarkdown: noop } });
  t.after(() => view.dispose());
  view.render('Markdown', { text: 'a', growing: true });
  t.mock.timers.tick(20);
  assert.equal(view.render('Markdown', { text: 'ab', growing: true }).result.props.text, 'a');
  const done = view.render('Markdown', { text: 'abc', growing: false });
  assert.deepEqual([done.result.props.text, done.renders.length], ['abc', 1]);
  t.mock.timers.tick(200);
  assert.equal(view.render('Markdown', { text: 'abcd', growing: true }).result.props.text, 'abc', 'growing again, it goes on from what was shown');
});

test('shell variables, quoted or in code, and amounts are no formula; real inline and display formulas still are', t => {
  for (const source of ['cp "$SRC" "$DST"', 'run "$A"/"$B"', 'use `$HOME` and `$USER`', 'echo $A-$(date) ${B}-${C}', '$5 and $10', 'from $3.50/$4']) {
    assert.equal(mayContainMath(source), false, source);
  }
  for (const source of ['$x$', 'the $n$th one', "$f'(x)$", '$(a,b)$ open', '$\\frac{1}{2}$', '$$\nx^2\n$$', '\\(x\\)', '\\[x\\]', '$x$是']) {
    assert.equal(mayContainMath(source), true, source);
    assert.match(readingMarked.parse(source), /class="katex/, source);
  }
  const lines = ['for f in $FILES; do echo "$f" > "$OUT/$f.log"; done', 'cp "$SRC" "$DST" && echo $?', 'if [ -z "$1" ]; then echo "usage: $0"; fi'];
  let shell = '';
  for (let index = 0; shell.length < 40000; index++) shell += lines[index % lines.length] + '\n';
  const time = math => { const start = performance.now(); for (let run = 0; run < 5; run++) readingMarked.parse(shell, { breaks: true }, math); return (performance.now() - start) / 5; };
  time(true); time(false);
  t.diagnostic(`40 KB of shell, ${shell.split('$').length - 1} dollars: ${time(true).toFixed(1)} ms as laid out, ${time(false).toFixed(1)} ms by the plain parser`);
  assert.equal(mayContainMath(shell), false, 'the plain parser takes it');
});

test('the diagrams’ face is read again only when the root’s theme, style or class changes', t => {
  const observed = [];
  stubGlobals(t, { window: {}, document: { documentElement: {} }, getComputedStyle: () => ({ fontFamily: 'UI' }),
    MutationObserver: class { observe(target, options) { observed.push(options); } } });
  const { keepFont } = rendererLoader({ dompurify: { __esModule: true, default: noop }, './themes.ts': { currentTheme: () => 'dark' }, './diagram-stage.ts': {},
    './diagram-look.ts': {}, './diagram-guard.ts': { LIMITS: {} } })('src/features/reading/markdown-diagram.ts');
  keepFont(); keepFont();
  assert.deepEqual(observed, [{ attributes: true, attributeFilter: ['data-theme', 'style', 'class'] }]);
});

// The reading view's Markdown in Chromium, bundled by Vite for a bare page: `show` lays a reply out and commits it before it returns.
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
test('in Chromium a block switched to its source, a drawn diagram’s too, stays so with its button pressed when the reply is laid out again; each copy button is named for its block and speaks', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 120000,
}, async t => {
  const root = path.resolve(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = file => JSON.stringify(path.join(root, file).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.tsx'), [`import { flushSync } from ${at('node_modules/react-dom/index.js')};`,
    `import { createRoot } from ${at('node_modules/react-dom/client.js')};`, `import { createElement } from ${at('node_modules/react/index.js')};`,
    `import { Markdown } from ${at('src/features/reading/Markdown.tsx')};`, 'const view = createRoot(document.getElementById("root"));',
    '(window as any).show = (text: string) => flushSync(() => view.render(createElement(Markdown, { text })));'].join('\n'));
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  const { default: react } = await import(pathToFileURL(path.join(root, 'node_modules/@vitejs/plugin-react/dist/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', plugins: [react()], define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': 'document.baseURI' },
    build: { outDir: 'out', cssCodeSplit: false, lib: { entry: 'entry.tsx', formats: ['iife'], name: 'harness', fileName: () => 'h.js', cssFileName: 'h' } } });
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><meta charset="utf-8"><body><div id="root"></div><script src="out/h.js"></script>');
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(pathToFileURL(path.join(dir, 'page.html')).href);
  const reply = '开头\n\n```md\n# 草稿\n```\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n```js\nconst a = 1;\n```\n';
  await page.evaluate(text => window.show(text), reply);
  await page.waitForFunction(() => document.querySelector('.reading-code.is-diagram [data-code-source]'));
  // Each block: shown as source; its source button pressed, and whether its words are its name (showing the preview); its copy button's name and voice.
  const blocks = () => page.evaluate(() => [...document.querySelectorAll('.reading-code')].map(frame => {
    const toggle = frame.querySelector('[data-code-source]'), copy = frame.querySelector('[data-copy-code]');
    return [frame.classList.contains('is-source'), toggle?.getAttribute('aria-pressed'), toggle && toggle.textContent === toggle.getAttribute('aria-label'),
      copy.getAttribute('aria-label'), copy.getAttribute('aria-live')];
  }));
  const before = await blocks();
  assert.deepEqual(before.map(block => block.slice(0, 3)), [[false, 'false', true], [false, 'false', true], [false, undefined, null]]);
  assert.equal(new Set(before.map(block => block[3])).size, 3, 'each copy button names its own block');
  assert.deepEqual(before.map(block => [/[123]/.exec(block[3])?.[0], block[4]]), [['1', 'polite'], ['2', 'polite'], ['3', 'polite']]);
  // The feed's clicks: both documents to their source, and the last copy button copied.
  await page.evaluate(() => {
    for (const frame of [...document.querySelectorAll('.reading-code')].slice(0, 2)) { frame.classList.add('is-source'); frame.querySelector('[data-code-source]').textContent = '…'; }
    const copy = document.querySelectorAll('[data-copy-code]')[2]; copy.textContent = '…'; copy.dataset.copied = 'true'; window.copied = copy;
  });
  assert.deepEqual((await blocks()).map(block => block[1]), ['true', 'true', undefined]);
  await page.evaluate(text => window.show(text), `${reply}\n后面的文字`);
  assert.deepEqual((await blocks()).map(block => block.slice(0, 3)), [[true, 'true', false], [true, 'true', false], [false, undefined, null]]);
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-copy-code]')[2] === window.copied && window.copied.isConnected), true);
});
