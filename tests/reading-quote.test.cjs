const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { identifiers } = require('./helpers/source-structure.cjs');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
const { QUOTE_LINES, QUOTE_CHARS, splitQuote, quoteExcerpt, plainExcerpt, withQuote, placePictures } = require('../src/features/reading/message-quote.ts');

test('a picture placeholder pairs with the recorded pictures in order; it goes only where its picture is shown', () => {
  const all = () => true, some = src => src === 'a';
  assert.deepEqual(placePictures('[Image #25]这种好像是没有正确渲染', ['a'], all), { text: '这种好像是没有正确渲染', missing: 0 });
  assert.deepEqual(placePictures('[Image #26][Image #27] 间距 [Image #28]', ['a', 'b'], all), { text: '间距', missing: 1 }, 'a placeholder past the pictures is missing');
  assert.deepEqual(placePictures('[Image #3] and [Image #4]', ['a', 'b'], some), { text: 'and [Image #4]', missing: 0 }, 'a picture not shown keeps its words');
  assert.deepEqual(placePictures('[Image #29]', ['a'], all), { text: '', missing: 0 }, 'only a picture leaves no words');
  const plain = 'no  pictures  here ';
  assert.equal(placePictures(plain, ['a'], all).text, plain, 'words without a placeholder are untouched');
});

// The rendering and send-flow tests of quotes sit beside the harnesses they use, in reading-ui.test.cjs.

test('a quote is the message\'s own words: at most 6 lines and 400 characters, cut with an ellipsis', () => {
  assert.equal(QUOTE_LINES, 6); assert.equal(QUOTE_CHARS, 400);
  const nine = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join('\n');
  assert.equal(quoteExcerpt(nine), 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6…');
  assert.equal(quoteExcerpt(nine.split('\n').slice(0, 6).join('\n')), 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6', 'exactly six lines is not cut');
  assert.equal(quoteExcerpt('x'.repeat(500)), `${'x'.repeat(400)}…`);
  assert.equal(quoteExcerpt('x'.repeat(400)), 'x'.repeat(400), 'exactly 400 characters is not cut');
  assert.equal(quoteExcerpt(`a${'😀'.repeat(250)}`), `a${'😀'.repeat(199)}…`, 'a cut never leaves half a character');
});

test('one blank line stays between blocks and counts toward the 6 lines; its edges, repeats and trailing spaces go', () => {
  assert.equal(quoteExcerpt('a\n\n  \n\nb  \r\nc'), 'a\n\nb\nc');
  assert.equal(quoteExcerpt('\n\n  a\n\n'), '  a', 'blank edges are dropped');
  assert.equal(quoteExcerpt('  \n\n'), '', 'an empty message has nothing to quote');
  assert.equal(quoteExcerpt('1\n2\n3\n4\n5\n\n7'), '1\n2\n3\n4\n5…', 'the blank line is the 6th line, and nothing hangs before the ellipsis');
  assert.equal(quoteExcerpt('1\n2\n3\n4\n\n6'), '1\n2\n3\n4\n\n6', 'six lines with a blank one are not cut');
  assert.ok(quoteExcerpt(`${'x'.repeat(100)}\n\n${'y'.repeat(400)}`).length <= QUOTE_CHARS + 1, 'a blank line never lifts the character bound');
});

test('a paragraph after a list stays its own block in the sent quote, so it never nests in the last item', () => {
  const excerpt = quoteExcerpt('读取分块：\n- 保留偏移量\n- 补上换行\n\n文件结束时冲刷剩余内容。');
  const sent = withQuote(excerpt, '继续');
  assert.equal(sent, '> 读取分块：\n> - 保留偏移量\n> - 补上换行\n>\n> 文件结束时冲刷剩余内容。\n\n继续');
  assert.deepEqual(splitQuote(sent), { quote: excerpt, who: null, rest: '继续' });
  assert.match(readingMarked.parse(excerpt), /<\/ul>\s*<p>文件结束时冲刷剩余内容。<\/p>/, 'the paragraph is outside the list');
  assert.doesNotMatch(readingMarked.parse(excerpt.replace('\n\n', '\n')), /<\/ul>\s*<p>/, 'without the blank line it would be a lazy continuation');
});

test('quoting a message that carries a quote takes its words only, so quotes never nest', () => {
  assert.equal(quoteExcerpt('> old\n> older\n\nnew words'), 'new words');
  assert.equal(quoteExcerpt('> only a quote'), '');
});

test('a quote is "> " lines, a blank line, then the words; a message without one is untouched', () => {
  assert.equal(withQuote('a\nb', 'hi'), '> a\n> b\n\nhi');
  assert.equal(withQuote(undefined, 'hi'), 'hi');
  assert.equal(withQuote('', 'hi'), 'hi');
  assert.ok(withQuote('/status', 'hi').startsWith('> /status'), 'quoted slash text opens with "> ", never as a command');
});

test('the leading quote block is read back exactly', () => {
  assert.deepEqual(splitQuote(withQuote('x\ny', 'z')), { quote: 'x\ny', who: null, rest: 'z' });
  assert.deepEqual(splitQuote('> a\n> b\n\nhi'), { quote: 'a\nb', who: null, rest: 'hi' });
  assert.deepEqual(splitQuote('> a\r\n\r\nhi'), { quote: 'a', who: null, rest: 'hi' });
  assert.deepEqual(splitQuote('> a\nthen'), { quote: 'a', who: null, rest: 'then' });
  assert.deepEqual(splitQuote('>\n> b\n\nhi'), { quote: '\nb', who: null, rest: 'hi' });
  assert.deepEqual(splitQuote('plain words'), { quote: null, who: null, rest: 'plain words' });
  assert.deepEqual(splitQuote('>=5 items\n> later'), { quote: null, who: null, rest: '>=5 items\n> later' }, 'only "> " opens a quote, and only at the start');
  assert.deepEqual(splitQuote('words\n> not leading'), { quote: null, who: null, rest: 'words\n> not leading' });
});

test('the quote styles use theme tokens and the spacing scale only', () => {
  const css = readCss('src/features/reading/reading-quote.css');
  assert.deepEqual(css.declarations.filter(({ value }) => /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i.test(value)), [], 'no literal colours');
  const scale = new Set([0, 2, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64]);
  const spacing = css.declarations.filter(({ property }) => /(?:padding|margin|gap|top|right|left|bottom)[a-z-]*$/.test(property))
    .flatMap(({ value }) => value.match(/-?\d+(?:\.\d+)?px/g) ?? []);
  for (const value of spacing) assert.ok(scale.has(Math.abs(parseFloat(value))), `${value} is off the spacing scale`);
});

test('the message menu is the standard dropdown at the pointer; the old corner button and its reserved column are gone', t => {
  const css = readCss('src/features/reading/reading-quote.css');
  assert.deepEqual(css.blocks.filter(({ selector }) => selector.includes('reading-quote-action')), [], 'no quote button styles');
  assert.deepEqual(css.declarations.filter(({ property, value }) => property === 'padding-right' && value === '40px'), [], 'no column reserved for a button');
  assertRule(css, '.reading-message-menu', { position: 'fixed' });
  assertRule(css, '.reading-user:focus-visible, .reading-assistant:focus-visible', { outline: '2px solid var(--focus-ring)' }, 'a focused message shows the standard ring');
  assert.deepEqual(identifiers('src/features/reading/ReadingQuote.tsx', ['QuoteAction']), []);
  const noop = () => {};
  const menu = hookHarness('src/features/reading/MessageMenu.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }), './i18n': { t: text => text }, './NativeToast': {}, './reply-links.ts': {},
    './message-menu': require('../src/features/reading/message-menu.ts'), 'react-dom': { createPortal: node => node },
  });
  stubGlobals(t, { document: { body: {}, addEventListener: noop, removeEventListener: noop } }, () => menu.dispose());
  const tree = menu.render('MessageMenu', { place: { x: 20, y: 40, selected: '' }, quote: { disabled: null }, text: 'reply' }).result;
  assert.equal(tree.props.className, 'dropdown reading-message-menu');
  assert.equal(tree.props.role, 'menu');
  assert.deepEqual(tree.props.style, { left: 20, top: 40 });
});

test('the message menu rules: the selection inside the message wins, links and controls keep their own menu, keys open it, it stays in the window', () => {
  const { selectedWithin, menuText, keepsOwnMenu, opensMenu, menuPlace } = require('../src/features/reading/message-menu.ts');
  const element = { contains: node => node === 'in' };
  const selection = (text, anchor = 'in', focus = 'in', collapsed = false) => ({ isCollapsed: collapsed, anchorNode: anchor, focusNode: focus, toString: () => text });
  assert.equal(selectedWithin(element, selection('  picked \n')), 'picked');
  assert.equal(selectedWithin(element, selection('x', 'in', 'out')), '', 'reaching outside the message');
  assert.equal(selectedWithin(element, selection('x', 'out', 'out')), '');
  assert.equal(selectedWithin(element, selection('x', 'in', 'in', true)), '', 'a caret is no selection');
  assert.equal(selectedWithin(element, selection('   ')), '', 'blank');
  assert.equal(selectedWithin(element, null), '');
  assert.equal(menuText('whole', 'part'), 'part'); assert.equal(menuText('whole', ''), 'whole');
  assert.equal(keepsOwnMenu(null), false);
  assert.equal(keepsOwnMenu({ closest: selector => selector.split(', ').includes('a') ? {} : null }), true);
  assert.equal(keepsOwnMenu({ closest: () => null }), false);
  const keys = { shiftKey: false, ctrlKey: false, altKey: false, metaKey: false };
  assert.equal(opensMenu({ ...keys, key: 'ContextMenu' }), true);
  assert.equal(opensMenu({ ...keys, key: 'F10', shiftKey: true }), true);
  assert.equal(opensMenu({ ...keys, key: 'F10' }), false);
  assert.deepEqual(menuPlace(5, 5, { width: 1000, height: 800 }), { x: 8, y: 8 });
  assert.deepEqual(menuPlace(999, 799, { width: 1000, height: 800 }), { x: 810, y: 704 });
});

test('the chip shows the excerpt as one clean line: Markdown markers dropped, lists and lines joined', () => {
  assert.equal(plainExcerpt('我读了 `parser.cjs`，问题出在分块读取：\n1. 读到半行时没有保留偏移量；\n2. 文件末尾没有换行。'),
    '我读了 parser.cjs，问题出在分块读取： 读到半行时没有保留偏移量； 文件末尾没有换行。');
  assert.equal(plainExcerpt('## Title\n- **bold** and *it* and ~~gone~~\n> quoted\n[a link](https://x.y/z) end'), 'Title bold and it and gone quoted a link end');
  assert.equal(plainExcerpt('3) third\n+ plus item'), 'third plus item');
  assert.equal(plainExcerpt('snake_case stays'), 'snake_case stays', 'single underscores are words, not emphasis');
  assert.equal(plainExcerpt('a…'), 'a…'); assert.equal(plainExcerpt(''), '');
});

test('the quote block is laid out by the Markdown renderer and the chip is one line with an ellipsis', () => {
  const css = readCss('src/features/reading/reading-quote.css');
  assert.notEqual(css.rule('.reading-user-quote')['white-space'], 'pre-wrap', 'not raw pre-wrapped text');
  assertRule(css, '.reading-quote > span', { 'white-space': 'nowrap', 'text-overflow': 'ellipsis' });
  const icons = new Proxy({}, { get: () => () => null });
  const quote = rendererLoader({
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './message-quote': require('../src/features/reading/message-quote.ts'),
  })('src/features/reading/ReadingQuote.tsx');
  const chip = elements(quote.QuoteChip({ quote: { who: 'Claude', excerpt: '**Excerpt**\n- important' } }));
  assert.ok(chip.every(node => !node.props.className?.split(' ').includes('reading-quote-action')));
  const text = chip.find(node => node.type === 'span').props;
  assert.deepEqual([text.children, text.title], ['Excerpt important', 'Excerpt important']);
  const marked = { who: 'Lead', excerpt: '@总指挥 @测试 帮我看下' }, team = { lead: 'Lead', members: [{ sent: '总指挥', shown: 'Lead' }, { sent: '测试', shown: 'QA' }] };
  const line = elements(quote.QuoteChip({ quote: marked, ...team })).find(node => node.type === 'span').props.children;
  assert.equal(line, '@Lead @QA 帮我看下', 'the marks a waiting quote begins with are shown by the names of the owner’s language');
  assert.equal(marked.excerpt, '@总指挥 @测试 帮我看下', 'and the quote itself is sent as it was said');
  const Markdown = () => null, { UserMessage } = rendererLoader({
    '@phosphor-icons/react': icons, './i18n': { t: text => text }, './UserAvatar': {}, './Timeline': {}, './Markdown': { Markdown },
    './file-popup': {}, './message-quote': require('../src/features/reading/message-quote.ts'),
    './pasted-pictures': require('../src/features/reading/pasted-pictures.ts'), './time': {},
  })('src/features/reading/PendingPromptEntries.tsx');
  const block = elements(UserMessage({ text: '> quoted\n\nwords' })).find(node => node.type === 'blockquote');
  assert.equal(block.props.className, 'reading-user-quote');
  const [who, words] = block.props.children;
  assert.equal(who, null, 'a quote with no speaker line names nobody');
  assert.equal(words.type, Markdown);
  assert.equal(words.props.text, 'quoted');
  // A message read back from its record shows whose words its quote carries, above them.
  const said = elements(UserMessage({ text: withQuote('用主色。', '好的', '前端') })).find(node => node.type === 'blockquote');
  const [cite, quoted] = said.props.children;
  assert.deepEqual([cite.type, cite.props.className, cite.props.children], ['cite', 'reading-user-quote-who', ['前端', '：']]);
  assert.equal(quoted.props.text, '用主色。');
  assertRule(css, '.reading-user-quote-who', { display: 'block', 'font-weight': 'var(--fw-strong)', color: 'var(--text-1)' });
});

test('a quote names whose words it carries on its first line, and is read back with the speaker apart; an older quote has none', () => {
  const sent = withQuote('第一行\n- 第二行', '继续', '前端');
  assert.equal(sent, '> **前端**：\n> 第一行\n> - 第二行\n\n继续', 'the lead or the member it goes to reads who said it');
  assert.deepEqual(splitQuote(sent), { quote: '第一行\n- 第二行', who: '前端', rest: '继续' });
  assert.equal(quoteExcerpt(sent), '继续', 'quoting it again takes its own words, never the speaker or the quote');
  assert.deepEqual(splitQuote('> **Frontend**:\n> words\n\nok'), { quote: 'words', who: 'Frontend', rest: 'ok' }, 'either colon reads back');
  assert.deepEqual(splitQuote('> a\n> b\n\nhi'), { quote: 'a\nb', who: null, rest: 'hi' }, 'an older quote has no speaker');
  assert.deepEqual(splitQuote('> **只有粗体**：\n\nhi'), { quote: '**只有粗体**：', who: null, rest: 'hi' }, 'a lone bold line is the quote itself');
  assert.equal(withQuote('x', 'y', '  '), '> x\n\ny', 'no name, no speaker line');
  assert.equal(withQuote('x', 'y', '**前*端**\n'), '> **前 端**：\n> x\n\ny', 'a name cannot break the speaker line or the block');
  assert.equal(withQuote(undefined, 'y', '前端'), 'y', 'no quote, nothing added');
});

test('what was saved under the app’s former name is shown under the new one, and names in paths, addresses and commands stay', () => {
  const { quotedSpeaker } = require('../src/features/reading/quoted-speaker.ts'), { shownMarks, shownName } = require('../src/shared/app-name.ts');
  const same = text => text;
  assert.equal(quotedSpeaker('Agentrix', [], same), 'Kapelo');
  assert.equal(quotedSpeaker('Agentrix', ['Agentrix'], same), 'Agentrix', 'a role of that name keeps it');
  assert.equal(shownMarks('[Agentrix notice 1] [Agentrix] Role run r1 has ended. Agentrix'), '[Kapelo notice 1] [Kapelo] Role run r1 has ended. Agentrix');
  assert.equal(shownName('原生会话暂不可用，请重启 Agentrix。'), '原生会话暂不可用，请重启 Kapelo。');
  for (const kept of ['C:\\Apps\\Agentrix\\data', 'Agentrix.exe', 'github.com/noeigenstate/Agentrix', 'agentrix_role', 'AGENTRIX_SEATS']) assert.equal(shownName(kept), kept);
});
