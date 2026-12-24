// The "@name" marks in the words of the lead and the members: a paragraph or an item that opens with a member's name, and whom a member's message goes to.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { plainNames, openedBy, withoutMark } = require('../src/features/reading/member-names.ts');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');

const TEAM = ['总指挥', '后端', '前端', '前端设计', { sent: '测试', shown: 'Tests' }];
const names = plainNames(TEAM), lay = text => names.marked(readingMarked.parse(names(text, false), { breaks: true }));
const marksIn = html => [...html.matchAll(/<span class="reading-room-mark">([^<]+)<\/span>/g)].map(([, name]) => name);
const mark = name => `<span class="reading-room-mark">@${name}</span>`;

test('a paragraph or an item that opens with members draws each as a mark, one or several in a row', () => {
  for (const [text, marks] of [['@ 后端 修好了，请 @前端 看。', ['@后端']], ['@后端 @前端设计、@Tests：一起看', ['@后端', '@前端设计', '@Tests']],
    ['好了。\n\n- @后端 改\n- [ ] @ 前端 等\n1. **@测试**、**@backend**：跑', ['@后端', '@前端', '@测试', '@backend']], ['- 一\n\n  @后端 续', ['@后端']],
    ['## 分工\n@后端 改', ['@后端']], ['==@后端== 先改', ['@后端']]]) {
    assert.deepEqual(marksIn(lay(text)), marks, text);
    assert.equal(lay(text).match(/@/g).length, marks.length, `${text}: no other @ is left`);
  }
  assert.equal(lay('@ 后端 修好了'), `<p>${mark('后端')} 修好了</p>\n`);
});

test('the owner’s @, files, addresses, code, quotes and names of nobody in the team are no marks', () => {
  for (const text of ['@主人 请定', '@Owner please', '@src/a.ts 改了', '@后端/a.ts 改了', '@测试.md', '`@后端` 是名字', '```\n@后端\n```', '    @后端', '@别人 看', '> @后端 说过', 'me@tests.com', '@backends'])
    assert.deepEqual(marksIn(lay(text)), [], text);
  assert.equal(plainNames([]), undefined, 'without a team there is nothing to mark');
});

test('whom a message goes to opens its first line, in the size of what follows, or has its own line above a list or code', () => {
  const to = `<span class="reading-room-to">${mark('总指挥')}</span>`;
  assert.equal(openedBy('<p>好了</p>', '总指挥'), `<p>${to} 好了</p>`);
  assert.equal(openedBy('<h2>摘要</h2>', '总指挥'), `<h2>${to} 摘要</h2>`);
  for (const block of ['<ul><li>一</li></ul>', '<div class="reading-code"></div>', '<table></table>', '']) assert.equal(openedBy(block, '总指挥'), `<p>${to}</p>${block}`);
  assert.ok(openedBy('', '<b>').includes('@&lt;b&gt;'));
});

test('a mark the words open with already is taken off them, never a longer name nor a sign of the bold around it', () => {
  const own = text => withoutMark(text, ['前端'], TEAM);
  for (const text of ['@前端 好', '@ 前端：好', '**@前端** 好', '**@前端：** 好', '@Frontend, 好', '@前端好']) assert.equal(own(text), '好', text);
  assert.equal(own('**@前端 好。** 完'), '**好。** 完');
  for (const text of ['@前端设计 好', '@前端们 好', '@前端/a.ts 好', '请 @前端 看', '@后端 好']) assert.equal(own(text), text);
});

test('Markdown draws the marks in a written and a growing reply alike, and the receiver’s once, above a paragraph that calls the owner', t => {
  const box = { innerHTML: '', querySelectorAll: () => [] };
  stubGlobals(t, { window: { agentrix: {} }, document: { documentElement: { dataset: {}, lang: '' }, createElement: () => ({ ...box }) } });
  const { Markdown } = rendererLoader({ './useLongMarkdown': { QUICK: 1e6, parsedMarkdown() {}, useLongMarkdown: () => false }, './PathText': { PathText: ({ text }) => text },
    './reading-paths': { FILE_POSITION: /^$/, markReadingPaths() {} },
    dompurify: { __esModule: true, default: () => ({ sanitize: html => html, isSupported: true }) } }, /^\.{1,2}\/(?!.*\.(?:json|css)$)/)('src/features/reading/Markdown.tsx');
  const draw = props => renderToStaticMarkup(React.createElement(Markdown, { names, ...props }));
  const text = names('@ 后端 好了。\n\n- @前端 看', false);
  for (const props of [{}, { growing: true }, { lead: null }]) assert.deepEqual(marksIn(draw({ text, ...props })), ['@后端', '@前端'], JSON.stringify(props));
  assert.deepEqual(marksIn(draw({ text, to: '总指挥' })), ['@总指挥', '@后端', '@前端']);
  const asks = draw({ text: '@主人 选哪个？\n\n其余好了。', ownerAsk: true, to: '总指挥' });
  assert.match(asks, /^<div class="reading-owner-parts"><p class="reading-plain"><span class="reading-room-to">.*?@总指挥<\/span><\/span><\/p><div class="reading-owner-ask"><span class="reading-room-mark">@主人/);
  assert.deepEqual(marksIn(asks), ['@总指挥', '@主人']);
});
