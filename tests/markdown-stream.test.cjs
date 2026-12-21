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
});
function markdownView(t, { parse = text => `<p>${text}</p>`, long = () => null, reply = { querySelectorAll: () => [] } } = {}) {
  const observers = [];
  stubGlobals(t, { window: {}, document: { createElement: () => ({ innerHTML: '', querySelectorAll: () => [] }) },
    MutationObserver: class { constructor(seen) { observers.push(seen); } observe() {} disconnect() {} } });
  const runtime = Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (type, props, key) => {
    if (props.className === 'reading-markdown') { reply.html = props.dangerouslySetInnerHTML.__html; props.ref.current = reply; }
    return jsx[name](type, props, key);
  }]));
  const view = hookHarness('src/features/reading/Markdown.tsx', { ...stands(parse), 'react/jsx-runtime': runtime,
    './useLongMarkdown': { QUICK: 40, DOCUMENTS: { language: /^md$/, limit: 100 }, parsedDocument: noop, useLongMarkdown: (...args) => long(...args) } });
  t.after(() => view.dispose());
  const exported = view.load('src/features/reading/Markdown.tsx');
  // The reply's own box: the element Markdown hands its text to, drawn in the same render.
  exported.Laid = props => { const text = exported.Markdown(props); return text.type(text.props); };
  return { draw: props => view.render('Laid', props).result, exported, observers };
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

// The quick layout of a growing reply, as the reading view runs it while the reply streams in: steps of 1 to 7 characters.
function stream(t, text, softBreaks, check) {
  const layOut = markdownView(t, { parse: (part, options) => readingMarked.parse(part, options) }).exported.growingLayout();
  for (let end = 0, step = 0; end < text.length;) {
    end = Math.min(text.length, end + 1 + step++ % 7);
    check(layOut(text.slice(0, end), softBreaks), text.slice(0, end));
  }
}

test('a growing reply parsed by its blocks gives byte for byte what parsing it whole gives, across lists, tables, fences, quotes, HTML and links', t => {
  for (const [text, softBreaks] of [[REPLY, false], [REPLY, true], [HTML_REPLY, false], [LINKED, false], [FORMULA, false]]) {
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
  const { exported } = markdownView(t, { parse: (part, options) => { parsed += part.length; return readingMarked.parse(part, options); } });
  const layOut = exported.growingLayout();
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
