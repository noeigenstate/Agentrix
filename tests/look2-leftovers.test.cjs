// A blocked web picture's label follows the language, and the preview around it is not drawn again.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');

for (const [kind, content] of [['short', 'text'], ['long', 'text\n\n'.repeat(6000)]])
  test(`a blocked picture in a ${kind} document takes the new language in place, and only when the language changes`, t => {
    const none = { querySelectorAll: () => [], append() {}, innerHTML: '' };
    stubGlobals(t, { window: {}, document: { documentElement: {}, createElement: () => ({ ...none, content: none }) } });
    const i18n = rendererLoader()('src/shared/i18n.ts');
    const view = hookHarness('src/features/files/MarkdownPreview.tsx', {
      './i18n': i18n, './markdown-emphasis': { markdownEmphasis: {} }, dompurify: { default: () => ({ sanitize: fragment => fragment }) }, marked: { Marked: class { parse() { return ''; } } },
    });
    t.after(() => view.dispose());
    const buttons = [{ dataset: { mdImage: 'https://a.test/1.png', mdAlt: '图' } }, { dataset: { mdImage: 'https://a.test/2.png', mdAlt: '' } }];
    const page = { querySelectorAll: selector => selector === 'button[data-md-image]' ? buttons : [] };
    const draw = language => {
      i18n.applyLanguage(language);
      const { result } = view.render('MarkdownPreview', { content, baseUrl: 'project-preview://grant/readme.md', onOpenLink() {} });
      return (kind === 'long' ? result.props.children[0] : result).props;
    };
    const labels = () => buttons.map(button => button.textContent);

    const chinese = draw('zh'); chinese.ref(page);
    assert.deepEqual(labels(), ['加载远程图片：图', '加载远程图片']);
    assert.equal(draw('zh').ref, chinese.ref, 'the same language leaves the page alone');
    const english = draw('en');
    assert.notEqual(english.ref, chinese.ref, 'React calls a ref again only when it is another one');
    chinese.ref(null); english.ref(page);
    assert.deepEqual(labels(), [i18n.t('加载远程图片：{alt}', { alt: '图' }), i18n.t('加载远程图片')]);
    assert.doesNotMatch(labels()[1], /\p{Script=Han}/u);
    assert.equal(english.dangerouslySetInnerHTML, chinese.dangerouslySetInnerHTML, 'the markup is not written again');
  });
