const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { Tokenizer } = require('marked');
const { THEMES } = require('../src/shared/themes.ts');
const { markdownTitle, readingMarked } = require('../src/features/reading/markdown-escape.ts');

const parse = (text, options) => readingMarked.parse(text, options);
const marks = html => [...html.matchAll(/<mark class="reading-mark is-(\w+)">(.*?)<\/mark>/g)].map(([, tone, words]) => [tone, words]);

test('the four paired marks colour the words they hug, and **bold** stays plain', () => {
  const html = parse('本轮 ==3 项== 改动，!!构建失败!!，++测试通过++，??要你决定??，**粗体**。');
  assert.deepEqual(marks(html), [['key', '3 项'], ['risk', '构建失败'], ['done', '测试通过'], ['open', '要你决定']]);
  assert.match(html, /<strong>粗体<\/strong>/);
  assert.deepEqual(marks(parse('==`npm test` **全部**==')), [['key', '<code>npm test</code> <strong>全部</strong>']]);
});

test('bold and the marks take words that begin or end with Chinese punctuation, in prose, lists and tables', () => {
  // The owner's sample showed **“…”** as stars around quoted words.
  const cases = [
    ['现在采用**“全分辨率物理计算 + 轻量化标准网格回传”**的双层策略', '<strong>“全分辨率物理计算 + 轻量化标准网格回传”</strong>的'],
    ['用**“文字”**后文', '用<strong>“文字”</strong>后文'], ['**‘单引’**，然后', '<strong>‘单引’</strong>，然后'],
    ['前文==“文字”==后文', '前文<mark class="reading-mark is-key">“文字”</mark>后文'],
    ['完成!!文字！!!，然后', '完成<mark class="reading-mark is-risk">文字！</mark>，然后'],
    ['结果++“通过”++。', '结果<mark class="reading-mark is-done">“通过”</mark>。'], ['等你??（决定）??', '等你<mark class="reading-mark is-open">（决定）</mark>'],
    ['==「结论」==：好', '<mark class="reading-mark is-key">「结论」</mark>：好'], ['!!“错误”!!', '<mark class="reading-mark is-risk">“错误”</mark>'],
    ['- **“要点”**：说明', '<li><strong>“要点”</strong>：说明</li>'], ['| 结论 |\n| --- |\n| ==“通过”== ✅ |', '<td><mark class="reading-mark is-key">“通过”</mark> ✅</td>'],
  ];
  for (const [source, expected] of cases) {
    const html = parse(source);
    assert.ok(html.includes(expected), `${source}\n${html}`);
    assert.doesNotMatch(html, /\*\*|==|!!|\+\+|\?\?/, source);
  }
});

test('a callout stands on the quiet ground without an edge, its title with an icon beside its words, over them only in a narrow conversation', () => {
  assertRule(sheet, '.reading-markdown blockquote.reading-alert', { border: '0', 'border-radius': 'var(--radius-control)', padding: 'var(--space-3) var(--space-4)',
    background: 'var(--quiet-ground)', 'grid-template-columns': 'max-content minmax(0, 1fr)' });
  assert.equal(sheet.rule('.reading-markdown .reading-alert > *')['grid-column'], '2');
  assert.equal(sheet.rule('.reading-markdown .reading-alert > *', '@container reading-scroll (max-width: 300px)')['grid-column'], '1');
  assert.equal(sheet.rule('.reading-alert-title::before').background, 'currentColor');
  for (const kind of ['note', 'tip', 'important', 'warning', 'caution']) assert.match(sheet.rule(`.reading-alert.is-${kind}`)['--alert-icon'], /^url\("data:image\/svg\+xml,/);
});

test('ordinary symbols stay text: spaces inside, a word character outside, a line break, repeats and code', () => {
  for (const source of ['a ?? b', 'x == y == z', 'i++ and j++', 'C++和C++11', 'Wow!! Great!!', 'a==b==c', '== a==', '==a ==', '=====', '+++x+++',
    '++a\nb++', '`==x==`', '==a `b== c`', '\\==x==', 'see https://a.com/?q==x== ok', 'C:\\proj\\c++\\a++b.ts', '$a==b==c$']) {
    assert.deepEqual(marks(parse(source)), [], source);
  }
  assert.deepEqual(marks(parse('```\n==x==\n```')), []);
  assert.deepEqual(marks(parse('=='.repeat(3000))), [], 'a long run of symbols stays text');
});

test('a pair late in a long paragraph is still found, and a long line keeps its hard break', () => {
  for (const prose of ['w `x` a1 '.repeat(3000), '长段落没有标点'.repeat(400), 'word '.repeat(2000)]) assert.deepEqual(marks(parse(prose + ' ==结论==')), [['key', '结论']]);
  assert.match(parse('word '.repeat(2000) + 'a  \nb', { breaks: false }), /a<br>b/);
});

test('a mark past an unbroken run of ASCII longer than one search stretch is still found', () => {
  for (const run of ['a'.repeat(257), 'a'.repeat(2000), 'x1/'.repeat(400)]) {
    for (const after of [' ==结论==', '\n==结论==', '。==结论==', ' 说明 ==结论==']) assert.deepEqual(marks(parse(run + after)), [['key', '结论']], `${run.length}${after}`);
  }
  assert.match(parse(`(${'a'.repeat(300)}@example.org ==x==`), /^<p>\(<a href="mailto:a{300}@example\.org">/, 'an address is not cut to look for a mark');
});

test('a symbol inside a link, code, a formula, a tag or an address closes no pair, and all of it is kept', () => {
  const link = '<a href="https://example.org/?v=YQ==">手册</a>';
  assert.equal(parse('==[手册](https://example.org/?v=YQ==)=='), `<p><mark class="reading-mark is-key">${link}</mark></p>\n`);
  assert.ok(parse('> [!TIP]\n> | 项 |\n> | --- |\n> | ==[手册](https://example.org/?v=YQ==)== |').includes(`<td><mark class="reading-mark is-key">${link}</mark></td>`));
  for (const [source, tone, words] of [
    ['++支持 ``C++`` 编译++', 'done', '支持 <code>C++</code> 编译'], ['==用 `a==` 比较==', 'key', '用 <code>a==</code> 比较'],
    ['==<b title="a==">文本</b>==', 'key', '&lt;b title="a=="&gt;文本&lt;/b&gt;'], ['==[示例](a.md "b==")==', 'key', '<a href="a.md" title="b==">示例</a>'],
    ['??看 <https://example.org/a??> 吗??', 'open', '看 <a href="https://example.org/a??">https://example.org/a??</a> 吗'],
    ['==[手册][v==]==\n\n[v==]: https://example.org/', 'key', '<a href="https://example.org/">手册</a>'], ['??a \\?? b??', 'open', 'a ?? b'],
    ['==见 https://example.org/?a=x==&b=1 说明==', 'key', '见 <a href="https://example.org/?a=x==&amp;b=1">https://example.org/?a=x==&amp;b=1</a> 说明'],
    ['==见 https://example.org/?v=YQ== 说明==', 'key', '见 <a href="https://example.org/?v=YQ==">https://example.org/?v=YQ==</a> 说明'],
  ]) assert.deepEqual(marks(parse(source)), [[tone, words]], source);
  const formula = parse('!!检查 $5!!$ 失败!!');
  assert.match(formula, /^<p><mark class="reading-mark is-risk">检查 [^]*class="katex"[^]* 失败<\/mark><\/p>\n$/);
  assert.ok(formula.includes('5!!'), 'the formula keeps its double factorial');
  assert.deepEqual(marks(parse('==https://example.org== 与 ==重点==')).map(([, words]) => words.replace(/<[^>]+>/g, '')), ['https://example.org', '重点']);
  assert.deepEqual(marks(parse('==C:\\work\\== 与 ==重点==')), [['key', 'C:\\work\\'], ['key', '重点']], 'a folder’s last backslash still closes');
});

test('words full of openers that close late or never are each read a few times, however many come before them', t => {
  const { tag } = Tokenizer.prototype, count = 200; let read = 0;
  t.after(() => { Tokenizer.prototype.tag = tag; });
  Tokenizer.prototype.tag = function(source) { if (source.startsWith('<?')) read++; return tag.call(this, source); };
  for (const part of ['==a <?b==c ', '==a`b` <? `c` ']) {
    read = 0; assert.ok(parse(part.repeat(count)).includes('&lt;?'), part);
    assert.ok(read <= count * 4, `${part}: ${read} reads of ${count} openers`);
  }
});

test('while a pair is still arriving its symbols stay as they are, and it is coloured once whole', () => {
  for (const source of ['==[手册](https://example.org/?v=YQ==)==', '++支持 ``C++`` 编译++', '==<b title="a==">文本</b>==', '!!构建失败!!']) {
    for (let length = 1; length < source.length; length++) assert.deepEqual(marks(parse(source.slice(0, length))), [], source.slice(0, length));
    assert.equal(marks(parse(source)).length, 1, source);
  }
});

test('formulas and titles keep their meaning beside a mark', () => {
  const html = parse('$a+b$ 是 ==结论==');
  assert.match(html, /class="katex"/);
  assert.deepEqual(marks(html), [['key', '结论']]);
  assert.equal(markdownTitle('==结论==：!!失败!!'), '结论：失败');
});

test('a quote opening with one of the five markers alone on its line becomes a titled callout', () => {
  for (const kind of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
    assert.equal(parse(`> [!${kind}]\n> 内容`), `<blockquote class="reading-alert is-${kind.toLowerCase()}">\n<p class="reading-alert-title"></p>\n<p>内容</p>\n</blockquote>\n`);
  }
  assert.match(parse('> [!warning]\n>\n> 段落'), /^<blockquote class="reading-alert is-warning">\n<p class="reading-alert-title"><\/p>\n<p>段落<\/p>/);
  assert.match(parse('> [!TIP]\n> 内容', { breaks: false }), /<p class="reading-alert-title"><\/p>\n<p>内容<\/p>/);
  for (const source of ['> [!NOTE] 同一行', '> [!NOTE]**x**', '> [!INFO]\n> x', '> 普通引用', '```\n> [!NOTE]\n```']) assert.doesNotMatch(parse(source), /reading-alert/, source);
});

test('an escaped callout marker stays text in a plain quote', () => {
  for (const marker of ['[\\!WARNING]', '[!WARNING\\]', '\\[!WARNING]', '\\[!WARNING\\]']) {
    assert.equal(parse(`> ${marker}\n> [文档](guide.md)`), '<blockquote>\n<p>[!WARNING]<br><a href="guide.md">文档</a></p>\n</blockquote>\n', marker);
  }
  assert.match(parse('> 外层\n>\n> > [!TIP]\n> > 内层'), /^<blockquote>\n<p>外层<\/p>\n<blockquote class="reading-alert is-tip">/);
});

test('a mermaid fence is marked for drawing only once its closing fence has arrived', () => {
  const closed = '```mermaid\nflowchart LR\nA-->B\n```';
  assert.match(parse(closed), /^<pre class="reading-diagram-source"><code class="language-mermaid">/);
  assert.match(parse('~~~mermaid\nA\n~~~~\n\n后文'), /<pre class="reading-diagram-source">/);
  for (const growing of ['```mermaid\nflowchart LR\nA-->B', '```mermaid\nflowchart LR\nA-->B\n', '```mermaid\nA\n~~~', '```mermaid\nA\n``']) {
    assert.doesNotMatch(parse(growing), /reading-diagram-source/, growing);
  }
  assert.doesNotMatch(parse('```js\nA\n```'), /reading-diagram-source/);
});

test('the Markdown worker lays out marks, callouts and diagrams as the quick parser does', t => {
  const previous = globalThis.self;
  t.after(() => { if (previous === undefined) delete globalThis.self; else globalThis.self = previous; });
  const replies = [];
  globalThis.self = { postMessage: message => replies.push(message) };
  require('../src/features/reading/markdown.worker.ts');
  const text = '长回复。'.repeat(1500) + '\n\n==结论==\n\n> [!NOTE]\n> 说明\n\n```mermaid\nflowchart LR\nA-->B\n```';
  globalThis.self.onmessage({ data: { id: 7, text, softBreaks: false } });
  assert.deepEqual(replies, [{ id: 7, html: parse(text) }]);
  assert.match(replies[0].html, /reading-mark is-key[\s\S]+reading-alert is-note[\s\S]+reading-diagram-source/);
});

const themes = readCss('src/shared/styles/themes.css'), sheet = readCss('src/features/reading/reading-marks.css');
const workbench = '.workspace-layout:not(:has(> .home-layer))';
const rgb = (value, tokens) => {
  const variable = /^var\((--[\w-]+)\)$/.exec(value);
  if (variable) return rgb(tokens[variable[1]], tokens);
  assert.match(value, /^#[\da-f]{6}$/i, value);
  return value.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
};
const luminance = color => color.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('a cell that is one state and nothing else is a small tag with the state’s icon', () => {
  const tag = sheet.rule('.reading-markdown .is-whole > .reading-mark:is(.is-done, .is-open, .is-risk)');
  assert.deepEqual([tag.height, tag['border-radius'], tag['white-space']], ['var(--h-tag)', 'var(--radius-pill)', 'nowrap']);
  for (const tone of ['done', 'open', 'risk']) assert.match(sheet.rule(`.reading-mark.is-${tone}`)['--state-icon'], /^url\("data:image\/svg\+xml,/);
});

test('every tone reads at 4.5:1 or more on the reply surfaces, on a callout and on its own tag in both themes; a marked word has its colour only, a callout’s title is bold', () => {
  const tones = ['.reading-mark.is-key', '.reading-mark.is-risk', '.reading-mark.is-done', '.reading-mark.is-open', '.reading-alert.is-note']
    .map(selector => sheet.rule(selector)['--mark-tone']);
  const quiet = Number(/var\(--text-1\) (\d+)%/.exec(readCss('src/features/reading/reading.css').rule('.reading-markdown')['--quiet-ground'])[1]) / 100;
  const mix = (over, under, share) => under.map((channel, index) => channel * (1 - share) + over[index] * share), states = [sheet.rule('.reading-mark.is-risk'),
    sheet.rule('.reading-mark.is-done'), sheet.rule('.reading-mark.is-open')].map(rule => rule['--mark-tone']);
  for (const { id } of THEMES) {
    const theme = `:root[data-theme="${id}"]`;
    for (const tokens of [{ ...themes.rule(':root'), ...themes.rule(theme) },
      { ...themes.rule(':root'), ...themes.rule(theme), ...themes.rule(workbench), ...themes.rule(`${theme} ${workbench}`) }]) {
      for (const tone of tones) {
        for (const surface of ['--bg-card', '--bg-app', '--bg-input', '--bg-hover']) {
          const ground = rgb(tokens[surface], tokens), ink = rgb(tone, tokens);
          const callout = mix(rgb(tokens['--text-1'], tokens), ground, quiet), tag = mix(ink, rgb(tokens['--bg-card'], tokens), parseFloat(tokens['--tag-mix']) / 100);
          assert.ok(contrast(ink, ground) >= 4.5, `${id} ${tone} on ${surface}`);
          // A callout stands in a reply or a message bubble: the input grey in the dark theme, the hover grey in the light one.
          if (surface !== '--bg-hover' || id === 'light') assert.ok(contrast(ink, callout) >= 4.5, `${id} ${tone} on the ${surface} callout`);
          if (states.includes(tone)) assert.ok(contrast(ink, tag) >= 4.5, `${id} ${tone} tag: ${contrast(ink, tag)}`);
        }
      }
    }
  }
  assert.equal(sheet.rule('.reading-markdown mark.reading-mark')['font-weight'], undefined, 'it takes the weight of its line');
  assert.equal(sheet.rule('.reading-markdown .reading-alert > .reading-alert-title')['font-weight'], 'var(--fw-strong)');
});
