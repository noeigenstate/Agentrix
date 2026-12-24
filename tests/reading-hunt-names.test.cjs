const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rendererLoader } = require('./helpers/hook-harness.cjs');
const { conversationView } = require('./helpers/conversation-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { plainNames } = require('../src/features/reading/member-names.ts');

const TEAM = ['总指挥', '后端', '前端', '前端设计', { sent: '测试', shown: 'Tests' }, '数据 #2'];
const plain = plainNames(TEAM), read = text => plain(text, false);

test('inside a sentence a member’s name loses the @ before it, in either language, the longest name first; one that opens a paragraph or an item keeps it, unspaced', () => {
  for (const [said, shown] of [['请 @后端 修。', '请后端修。'], ['@ 后端修好了，请@前端设计看。', '@后端修好了，请前端设计看。'], ['**@Tests** 和 @测试、@backend', '**@Tests** 和测试、backend'],
    ['@前端/@后端 和 @前端/后端', '@前端/@后端 和前端/后端'], ['- @数据 #2：好\n\n> @后端\n\n| @前端 |', '- @数据 #2：好\n\n> 后端\n\n| 前端 |'], ['看 src/a.ts，[@前端](a.md)', '看 src/a.ts，[前端](a.md)'],
    ['- 一\n\n    @ 后端 续\n', '- 一\n\n    @后端 续\n'], ['先看\n@后端 和', '先看\n后端和'], ['## @后端\n@ 前端 改', '## 后端\n@前端 改'],
    ['- [x] **@后端**、**@ 前端**：好\n- 请 @后端', '- [x] **@后端**、**@前端**：好\n- 请后端']]) assert.equal(read(said), shown);
  assert.equal(plainNames([]), undefined, 'without a team nothing is read');
  assert.equal(plainNames(['主人', '后端'])('@主人 请看 @后端', false), '@主人 请看后端');
});

test('between Chinese words the spaces an @ stood in go with it; those beside Latin words, code, another name and a mark stay', () => {
  for (const [said, shown] of [['改完交给 @测试 看。', '改完交给测试看。'], ['好。 @ 测试  看', '好。测试看'], ['用 API @后端 v2 看', '用 API 后端 v2 看'], ['看 `a` @后端 `b`', '看 `a` 后端 `b`'],
    ['请 @Tests 看', '请 Tests 看'], ['交给 @测试 @前端 看', '交给测试 前端看'], ['@后端 看', '@后端 看'], ['其他 空格 不动，请 @后端 看', '其他 空格 不动，请后端看']]) assert.equal(read(said), shown);
});

test('the owner’s @, files, addresses, other names and all code keep theirs', () => {
  for (const text of ['@主人 请定。', '@Owner please', '看 @src/a.ts 和 @后端/a.ts、@测试文件.md', 'me@tests.com，https://x.com/@backend', '@backend-notes @backends', '@别人', '用 `@后端` 和 ``a ` @后端``',
    '```\n@后端\n\n@前端\n```', '- 项\n  ~~~\n  @后端\n  ~~~', '说明\n\n    @后端\n\n    @前端', '[x](@后端)', '\\`@别人']) assert.equal(read(text), text);
});

test('as words are written an @ waits until it is known whose it is, and nothing drawn is taken back', () => {
  const whole = '请 @后端 和 @ 前端设计 看 `@后端`，@主人 定。\n\n```\n@后端\n```\n\n@前端 完', drawn = [];
  for (let end = 1; end <= whole.length; end++) drawn.push(plain(whole.slice(0, end), true));
  drawn.forEach((text, index) => assert.ok(text.startsWith(drawn[index - 1] ?? ''), JSON.stringify([drawn[index - 1], text])));
  assert.equal(read(whole), '请后端和前端设计看 `@后端`，@主人 定。\n\n```\n@后端\n```\n\n@前端 完');
  assert.deepEqual([plain('好 @后端', true), plain('好 @后端', false)], ['好', '好后端'], 'the last name waits only while more may come');
});

test('a reply is drawn, copied and quoted as one text, with the team’s names where there is a team', t => {
  const Markdown = () => null, Message = () => null, none = () => null;
  const view = conversationView({ './Markdown': { Markdown }, './MessageMenu': { MessageCard: Message }, './ReplyQuote': { ReplyQuote: none }, './FileCards': { FileCards: none } },
    { useContext: () => undefined, useMemo: run => run() });
  t.after(() => view.dispose());
  const draw = props => {
    const { result } = view.render('AssistantReply', { entry: { id: 'a', role: 'assistant', at: 1, text: '@ 后端 好了，@前端 看。' }, agent: 'claude', who: 'x', projectId: 'p', onError() {}, ...props });
    return [result.props.text, elements(result).find(({ type }) => type === Markdown).props.text];
  };
  assert.deepEqual(draw({ plain }), ['@后端 好了，前端看。', '@后端 好了，前端看。']);
  assert.deepEqual(draw({}), ['@ 后端 好了，@前端 看。', '@ 后端 好了，@前端 看。']);
});

// A block of a reply as the page has it: its bar's buttons, its source, and the line above a diagram that is not drawn.
const button = (text, attributes = {}) => ({ textContent: text, getAttribute: name => attributes[name] ?? null, setAttribute: (name, value) => { attributes[name] = value; } });
function block(copy, { toggle = null, note = null, html = '' } = {}) {
  const same = { isEqualNode: () => true }, classes = new Set(['reading-code']), gone = [];
  const parts = { pre: same, span: same, '[data-copy-code]': copy, '[data-code-source]': toggle, ':scope > .reading-diagram-note': note };
  return { nodeType: 1, nodeName: 'DIV', outerHTML: html, gone, classList: { contains: name => classes.has(name), add: name => classes.add(name) }, childNodes: [{}, {}],
    isEqualNode: () => false, querySelector: name => parts[name], removeAttribute: name => gone.push(name) };
}
const words = node => [node.textContent, node.getAttribute('aria-label')];

test('after a language switch a block that stays on the page names its buttons anew; what the reader copied or opened as source stays', t => {
  let laid = [];
  stubGlobals(t, { window: {}, document: { createElement: () => ({ childNodes: laid }) } });
  const { placeBlocks, restoreChoices } = rendererLoader({ dompurify: { __esModule: true, default: () => ({}) }, './markdown-escape': {}, './useLongMarkdown': { QUICK: 0 },
    './reading-paths': { FILE_POSITION: /^$/ }, './PathText': {}, './i18n': { t: text => ({ 源码: 'Source', 预览: 'Preview' })[text] }, './themes.ts': {},
    './markdown-diagram.ts': {}, './code-paint.ts': {}, './reply-lead.ts': {} })('src/features/reading/Markdown.tsx');
  const zh = more => ({ 'aria-label': '复制第 1 个', ...more }), copied = button('已复制', zh({ 'data-copied': 'true' })), source = text => button(text, { 'aria-label': '源码' });
  const page = [block(button('复制', zh()), { toggle: source('源码'), html: 'zh1' }), block(copied, { toggle: source('预览'), html: 'zh2' }),
    block(button('复制', zh()), { note: {}, html: 'zh3' })];
  const box = { replaceChildren() {}, append() {} }, placed = { box, nodes: page.map(node => ({ node, html: node.outerHTML })), count: 0, settled: 0 };
  laid = page.map((_, index) => block(button('Copy', { 'aria-label': `Copy ${index + 1}` }), { html: `en${index}` }));
  assert.deepEqual(placeBlocks(box, placed, { pieces: [], tail: '' }), { gone: [], fresh: [] }, 'the very same blocks');
  restoreChoices({ querySelectorAll: () => page }, { source: new Set([1]), opened: new Set(), copied: new Map([[1, copied]]) });
  assert.deepEqual(page.map(node => words(node.querySelector('[data-copy-code]'))), [['Copy', 'Copy 1'], ['已复制', 'Copy 2'], ['Copy', 'Copy 3']]);
  assert.deepEqual(page.slice(0, 2).map(node => words(node.querySelector('[data-code-source]'))), [['Source', 'Source'], ['Preview', 'Source']]);
  assert.deepEqual([page[1].classList.contains('is-source'), page[2].gone], [true, ['data-drawn']], 'and the line above a diagram not drawn is written again');
});
