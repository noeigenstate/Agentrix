const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Marked } = require('marked');
const { markdownEmphasis } = require('../src/shared/markdown-emphasis.ts');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
const { selectedWithin } = require('../src/features/reading/message-menu.ts');
const { replyFiles } = require('../src/features/reading/reply-files.ts');
const { leadText } = require('../src/features/reading/reply-lead.ts');

const parse = text => readingMarked.parse(text).trim();
const preview = new Marked(markdownEmphasis, { gfm: true });
const both = [parse, text => preview.parse(text).trim()];

test('a web address ends at the Chinese punctuation after it, and at the words right after its port', () => {
  const link = (address, href = address) => `<a href="${href}">${address}</a>`;
  for (const read of both) {
    for (const mark of ['。然后', '，后面', '）后', '、', '；', '：见', '」', '”', '！']) {
      assert.equal(read(`访问 https://a.com/x${mark}`), `<p>访问 ${link('https://a.com/x')}${mark}</p>`, mark);
    }
    assert.equal(read('www.a.com。'), `<p>${link('www.a.com', 'http://www.a.com')}。</p>`);
    assert.equal(read('打开http://localhost:5173即可'), `<p>打开${link('http://localhost:5173')}即可</p>`);
    assert.equal(read('https://a.com/路径/b?q=词'), `<p>${link('https://a.com/路径/b?q=词', encodeURI('https://a.com/路径/b?q=词'))}</p>`);
    assert.equal(read('(https://a.com/x_(y)).'), `<p>(${link('https://a.com/x_(y)')}).</p>`);
  }
});

test('a single ~ is a range or "about" and strikes nothing; two still do', () => {
  for (const read of both) {
    for (const text of ['1~2天，3~4天', '5~10 和 3~4', '~100元到~200元', '第一步~第二步~第三步']) assert.equal(read(text), `<p>${text}</p>`);
    assert.equal(read('1~2 天 ~~作废~~ 后'), '<p>1~2 天 <del>作废</del> 后</p>');
  }
});

test('a file or folder named with two underscores keeps them; bold words in underscores stay bold', () => {
  for (const read of both) {
    for (const text of ['__init__.py', 'src/__tests__/a.ts 和 __main__.py']) assert.equal(read(text), `<p>${text}</p>`);
    assert.equal(read('__done__. Next'), '<p><strong>done</strong>. Next</p>');
  }
});

test('variables between Chinese words or commas are no formula, and formulas there still are', () => {
  for (const text of ['设置$HOME和$PATH两个变量', '检查 $HOME、$PATH、$TEMP', '设置 $HOME 和$PATH', '$HOME,$PATH', '$PATH;$HOME']) assert.equal(parse(text), `<p>${text}</p>`);
  for (const text of ['已知$x$和$y$的值', '$v=速度$，后面', '$a,b$']) assert.match(parse(text), /class="katex"/, text);
  assert.match(parse('$x，$y$'), /^<p>\$x，<span /);
});

test('<br> breaks a line in a table’s cell, bold or not, and is text in code and anywhere else', () => {
  const cell = words => /<td>(.*)<\/td>/.exec(parse(`| a |\n|---|\n| ${words} |`))[1];
  assert.equal(cell('一<br>二<BR/>三'), '一<br>二<br>三');
  assert.equal(cell('**一<br />二**'), '<strong>一<br>二</strong>');
  assert.equal(cell('`<br>` <b>x'), '<code>&lt;br&gt;</code> &lt;b&gt;x');
  assert.equal(parse('| a |\n|---|\n| b |\n\n用 <br> 标签').split('\n').at(-1), '<p>用 &lt;br&gt; 标签</p>');
});

test('a picture no card shows is a link by its words, never nothing; one with a card stays the card’s', () => {
  assert.equal(parse('![架构图](https://a.com/x.png)'), '<p><a href="https://a.com/x.png">架构图</a></p>');
  assert.equal(parse('![](https://a.com/x.png)'), '<p><a href="https://a.com/x.png">https://a.com/x.png</a></p>');
  assert.equal(parse('![流程](out/flow.svg)'), '<p><a href="out/flow.svg">流程</a></p>');
  assert.equal(parse('[![构建 <1>](https://a.com/b.svg)](https://a.com)'), '<p><a href="https://a.com">构建 &lt;1&gt;</a></p>');
  assert.match(parse('![图](out/a.png)'), /^<p><img /);
});

test('a linked picture with brackets in its name has its card', () => {
  assert.deepEqual(replyFiles('![图](C:/out/图(1).png) 和 [页](out/a(2)/b.html)'), ['C:/out/图(1).png', 'out/a(2)/b.html']);
});

test('words copied with a formula in them keep their line breaks', () => {
  // The range over "一|∑|二|三": a formula and a <br> stand at 1 and 3 of its text.
  const text = '一∑二三', formula = { tagName: 'SPAN', at: 1, size: 1, getAttribute: () => encodeURIComponent('$x$') }, broken = { tagName: 'BR', at: 3, size: 0 };
  const range = (start, end) => ({ intersectsNode: () => true, cloneRange: () => range(start, end), toString: () => text.slice(start, end),
    setEndBefore: node => { end = node.at; }, setStartAfter: node => { start = node.at + node.size; } });
  const copied = nodes => selectedWithin({ contains: () => true, querySelectorAll: selector => nodes.filter(({ tagName }) => tagName !== 'BR' || /\bbr\b/.test(selector)) },
    { isCollapsed: false, anchorNode: {}, focusNode: {}, rangeCount: 1, getRangeAt: () => range(0, text.length), toString: () => 'as selected' });
  assert.equal(copied([formula, broken]), '一$x$二\n三');
  assert.equal(copied([broken]), 'as selected', 'without a formula the browser’s own words are taken');
});

test('a link to a file whose path has a space opens it, and its picture has its card', () => {
  assert.equal(parse('见 [报告](C:/my docs/a b.md) 和 [二](b.md)'), '<p>见 <a href="C:/my%20docs/a%20b.md">报告</a> 和 <a href="b.md">二</a></p>');
  assert.equal(parse('[行](out dir/a (1).ts:12)'), '<p><a href="out%20dir/a%20(1).ts:12">行</a></p>');
  assert.equal(parse('[x](D:\\my docs\\.out\\a.md)'), '<p><a href="D:%5Cmy%20docs%5C.out%5Ca.md">x</a></p>');
  for (const text of ['[注](见 上文)', '[x](https://a.com/a b.md)']) assert.doesNotMatch(parse(text), /">(?:注|x)</, text);
  assert.equal(parse('[a](b.md "看 c.md")'), '<p><a href="b.md" title="看 c.md">a</a></p>');
  assert.deepEqual(replyFiles('![图](C:/my docs/图 (1).png) 与 ![二](a.png "标题")'), ['C:/my docs/图 (1).png', 'a.png']);
  assert.match(parse('![图](C:/my docs/图 (1).png)'), /^<p><img /);
});

test('a conclusion is not cut inside its sentence at "e.g.", "!=" or "?."', () => {
  const rest = '\n\nOne more. And another.';
  for (const first of ['Fixed the races (e.g. on login).', 'Uses a, i.e. the old one.', '已修复 a!=b 的判断。', '加上 !important 后正常。', 'It reads a?.b now.']) {
    assert.equal(leadText(`${first} Next.${rest}`), `${first}\n\nNext.${rest}`);
  }
  assert.equal(leadText(`Done! Next.${rest}`), `Done!\n\nNext.${rest}`);
  assert.equal(leadText(`好了!后面。${rest}`), `好了!\n\n后面。${rest}`);
});
