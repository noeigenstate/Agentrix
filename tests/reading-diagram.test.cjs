const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');

const root = path.resolve(__dirname, '..');

test('Mermaid is pinned, bundled with the window and loaded only by the first diagram', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.devDependencies.mermaid, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.dependencies.mermaid, undefined);
  const sources = fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter(name => /\.tsx?$/.test(name))
    .map(name => [path.basename(name), fs.readFileSync(path.join(root, 'src', name), 'utf8')]);
  assert.deepEqual(sources.filter(([, text]) => /from 'mermaid[/']/.test(text)).map(([name]) => name), []);
  assert.deepEqual(sources.filter(([, text]) => text.includes("import('mermaid')")).map(([name]) => name), ['markdown-diagram.ts']);
});

// The independent security check's payloads: a dense two-way flowchart with line hops (1 KB), a swimlane layout of 15
// lanes of 10 labelled steps in one chain (5 KB), a 70×70 flowchart (one of four in a reply), and canvases a million px tall.
const names = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(' & ');
const dense = (count, prefix = 'a', head = '') => `${head}flowchart TB\n${names(prefix, count)} <--> ${names(prefix + 'z', count)}\n`;
const hops = dense(55, 'a', '---\nconfig:\n  lineHops: true\n---\n');
const steps = Array.from({ length: 150 }, (_, index) => `n${index}`);
const swimlanes = count => '---\nconfig:\n  layout: swimlane\n---\nflowchart LR\n' + Array.from({ length: count }, (_, lane) => `subgraph L${lane}[第 ${lane} 道]\n`
  + steps.slice(lane * 10, lane * 10 + 10).map(step => `  ${step}[步骤 ${step} 的说明]\n`).join('') + 'end\n').join('')
  + steps.slice(1, count * 10).map((step, index) => `${steps[index]} --> ${step}\n`).join('');
const lanes = swimlanes(15);
const packet = 'packet-beta\n0-200000: "huge"\n';
const tall = '---\nconfig:\n  xyChart:\n    width: 1000000\n    height: 1000000\n---\nxychart-beta\n  x-axis [a, b]\n  y-axis 0 --> 10\n  bar [1, 2]\n';
const sequence = 'sequenceDiagram\n' + Array.from({ length: 40 }, (_, index) => `  A->>B: 第 ${index} 条消息\n`).join('');
const pie = 'pie title 分布\n  "通过" : 42\n  "失败" : 8\n';
// The heaviest graph the limits let through: 8 groups of 10 labelled boxes and 65 links crossing between them.
const crossing = (count, box) => Array.from({ length: count }, (_, index) => `${box(index * 37 + 11)}-->${box(index * 53 + 29)}\n`).join('');
const within = (kind, groups = 8, links = 65) => `${kind}\n` + Array.from({ length: groups }, (_, lane) => `subgraph G${lane}[组 ${lane}]\n`
  + steps.slice(lane * 10, lane * 10 + 10).map(step => `  ${step}[步骤 ${step.slice(1)}]\n`).join('') + 'end\n').join('')
  + crossing(links, at => steps[at % (groups * 10)]);
const fences = sources => sources.map(source => '```mermaid\n' + source + '```').join('\n\n');
const guard = () => require('../src/features/reading/diagram-guard.ts');

test('diagram text carries no config: %%{init}%% directives and front matter are taken out, and any left refuses it', () => {
  const { prepareDiagram, LOCKED } = guard(), chart = 'flowchart LR\nA-->B';
  assert.equal(prepareDiagram(`---\nconfig:\n  lineHops: true\n---\n${chart}`).text, chart);
  assert.equal(prepareDiagram(`%%{init: {"layout": "swimlane", "x": {"y": 1}}}%%\n${chart}`).text, `\n${chart}`);
  assert.equal(prepareDiagram(`%%{init: {"lineHops": true}\n${chart}`), 'heavy');
  assert.equal(prepareDiagram(`---\nconfig:\n  layout: swimlane\n${chart}`), 'heavy');
  for (const key of ['layout', 'lineHops', 'limits', 'maxTextSize', 'maxEdges', 'flowchart', 'swimlane', 'xyChart', 'packet', 'venn', 'radar']) assert.ok(LOCKED.includes(key), key);
});

test('a diagram too heavy for the window is refused before Mermaid reads it; everyday ones are not', () => {
  const { prepareDiagram, LIMITS } = guard();
  for (const text of [hops, lanes, dense(70, 'c'), within('flowchart TB', 8, 66), packet, within('swimlane LR', 2), 'packet-beta\n+600: "a"\n+600: "b"\n', 'block-beta\ncolumns 100000\nA\n',
    `pie\n${'x'.repeat(3000)}`]) assert.equal(typeof prepareDiagram(text), 'string', text.slice(0, 40));
  for (const text of [sequence, pie, within('flowchart TB'), 'flowchart LR\n' + steps.slice(0, 40).map((step, index) => `${step} --> n${index + 1}\n`).join('')]) {
    assert.equal(prepareDiagram(text).text, text, text.slice(0, 40));
  }
  assert.ok(LIMITS.maxSourceLength <= 3000 && LIMITS.maxEdges <= 120 && LIMITS.maxNodes <= 80 && LIMITS.maxOutputLength <= 150_000);
});

test('a drawing larger than a reply shows is refused, and its own styles reach neither the app nor past its paint', () => {
  const { drawingSize, cleanSheet, cleanStyle } = guard();
  assert.deepEqual(drawingSize('0 0 900 40'), { width: 900, height: 40 });
  for (const box of ['0 0 100 293812', '-8 -8 1000000 1000000', '0 0 4500 4500', '0 0 0 10', null]) assert.equal(drawingSize(box), null, box);
  assert.equal(cleanSheet(':host { position: fixed; inset: 0 } .a { fill: red } ::slotted(p), .b { fill: url(https://x.example/a) }'),
    '{ position: fixed; inset: 0 } .a { fill: red }{}');
  assert.equal(cleanStyle('position: fixed; z-index: 9999; fill: #f9f !important; max-width: 900px; stroke-width: 2px'), 'fill: #f9f !important; stroke-width: 2px');
});

// What a diagram may hold the window's thread (ms): 120 on a desk machine, times the runner's scale (the workflow's
// AGENTRIX_TEST_TIMEOUT_SCALE). The macOS job's three cores run four test files at once and drew the first diagram in
// 572 ms to the Linux runner's 116, so it sets 3 as Windows does, and a Mac without that scale still takes 2. The heartbeat also
// counts the runner's own pauses, met by the same page idling as long: that much more is allowed, at most the budget
// again, so a diagram that holds the thread still fails on a stalled runner. Returns why it is over, or null.
function overBudget(name, { busy, idle, span }, { platform = process.platform, scale = timeoutScale } = {}) {
  const stretch = Math.max(scale, platform === 'darwin' ? 2 : 1), limit = 120 * stretch + Math.min(idle, 120 * stretch);
  return busy < limit ? null : `${name}: longest task ${Math.round(busy)} ms in ${Math.round(span)} ms, the idle page ${Math.round(idle)} ms;`
    + ` budget ${Math.round(limit)} ms (120 ms × ${stretch} + idle, ${platform})`;
}

test('a diagram may hold the window\'s thread 120 ms times the runner\'s scale, at least 2 on macOS, and as long more as the idle page pauses', () => {
  const run = { busy: 100, idle: 4, span: 300 };
  assert.equal(overBudget('desk', run, { platform: 'win32', scale: 1 }), null);
  assert.equal(overBudget('linux desk', { ...run, busy: 130 }, { platform: 'linux', scale: 1 }),
    'linux desk: longest task 130 ms in 300 ms, the idle page 4 ms; budget 124 ms (120 ms × 1 + idle, linux)');
  // A Mac without the workflow's scale: a run's 192 ms passes beside a page idling 10 ms, 260 ms does not.
  assert.equal(overBudget('mac', { ...run, busy: 192, idle: 10 }, { platform: 'darwin', scale: 1 }), null);
  assert.match(overBudget('mac', { ...run, busy: 260, idle: 10 }, { platform: 'darwin', scale: 1 }), /budget 250 ms \(120 ms × 2 \+ idle, darwin\)$/);
  // Linux and Windows keep their workflow's scale; a stalled runner adds at most the budget again.
  assert.match(overBudget('linux', { ...run, busy: 241, idle: 0 }, { platform: 'linux', scale: 2 }), /budget 240 ms/);
  assert.equal(overBudget('windows', { ...run, busy: 359, idle: 0 }, { platform: 'win32', scale: 3 }), null);
  assert.match(overBudget('stalled', { busy: 500, idle: 900, span: 600 }, { platform: 'darwin', scale: 1 }), /budget 480 ms/);
});

// A heartbeat of messages runs across a page's tasks while `work` runs, and the longest gap between two beats is the
// longest task (ms); `span` is how long it beat.
async function longestTask(page, work) {
  await page.evaluate(() => {
    const beat = window.__beat = { gap: 0, since: performance.now(), last: performance.now(), on: true }, channel = new MessageChannel();
    channel.port1.onmessage = () => { const now = performance.now(); beat.gap = Math.max(beat.gap, now - beat.last); beat.last = now; if (beat.on) channel.port2.postMessage(0); };
    channel.port2.postMessage(0);
  });
  await work();
  return page.evaluate(() => { window.__beat.on = false; return { busy: window.__beat.gap, span: performance.now() - window.__beat.since }; });
}

// The same heartbeat as long on the page with its reply taken away: the runner's own pauses, other test files sharing its
// cores, which stop the window with or without a diagram.
async function idleTask(page, span) {
  await page.evaluate(() => window.harness.show(''));
  return (await longestTask(page, () => page.evaluate(span => new Promise(resolve => setTimeout(resolve, span)), span))).busy;
}

const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The reading view's Markdown, bundled by Vite into one script for a bare page: `show` lays a reply out and commits it
// (layout effects included) before it returns.
async function harness(dir, alias = {}) {
  const at = file => JSON.stringify(path.join(root, file).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.tsx'), [
    `import { flushSync } from ${at('node_modules/react-dom/index.js')};`,
    `import { createRoot } from ${at('node_modules/react-dom/client.js')};`,
    `import { createElement, useRef } from ${at('node_modules/react/index.js')};`,
    `import { Markdown } from ${at('src/features/reading/Markdown.tsx')};`,
    `import { useStickToBottom } from ${at('src/features/reading/useStickToBottom.ts')};`,
    `import { sanitizeDiagram } from ${at('src/features/reading/markdown-diagram.ts')};`,
    `import { dressDiagram } from ${at('src/features/reading/diagram-look.ts')};`,
    `import { readingMarked } from ${at('src/features/reading/markdown-escape.ts')};`,
    ...['src/shared/styles/themes.css', 'src/shared/styles/typography.css', 'src/features/reading/reading.css'].map(file => `import ${at(file)};`),
    'const view = createRoot(document.getElementById("root")), entries = [{ id: "reply" }];',
    'const Follow = ({ text }: { text: string }) => { const scroller = useRef(null), content = useRef(null); useStickToBottom(scroller, content, entries, "c");',
    '  return createElement("div", { className: "reading-view", style: { display: "flex", height: 300 } }, createElement("div", { ref: scroller, className: "reading-scroll" },',
    '    createElement("div", { ref: content, className: "reading-content" }, createElement(Markdown, { text })))); };',
    '(window as any).harness = { sanitizeDiagram, dressDiagram, parse: (text: string) => readingMarked.parse(text, { breaks: true }),',
    '  show: (text: string, key = "", paths?: "short") => flushSync(() => view.render(createElement(Markdown, { text, key, paths }))),',
    '  follow: (text: string) => flushSync(() => view.render(createElement(Follow, { text }))),',
    '  inside: (selector: string) => [...document.querySelectorAll(".reading-diagram")].flatMap(picture => [...picture.shadowRoot!.querySelectorAll(selector)]) };',
  ].join('\n'));
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  const { default: react } = await import(pathToFileURL(path.join(root, 'node_modules/@vitejs/plugin-react/dist/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', plugins: [react()], resolve: { alias }, define: { 'process.env.NODE_ENV': '"production"', 'import.meta.url': 'document.baseURI' },
    build: { outDir: 'out', cssCodeSplit: false, lib: { entry: 'entry.tsx', formats: ['iife'], name: 'harness', fileName: () => 'h.js', cssFileName: 'h' } } });
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="out/h.css">'
    + '<body style="margin:0;background:var(--bg-card)"><div class="conversation-feed" style="width:480px"><div id="root"></div></div><script src="out/h.js"></script>');
  return pathToFileURL(path.join(dir, 'page.html')).href;
}

const flow = '```mermaid\nflowchart LR\n  A[开始] --> B{检查}\n  B -->|通过| C[完成]\n```';
const drawn = page => page.waitForFunction(() => window.harness.inside('svg').length);
const svgId = page => page.evaluate(() => window.harness.inside('svg')[0]?.id ?? null);

test('Chromium draws closed Mermaid blocks once, safely, at their own width and in the current theme', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath,
  timeout: 90000,
}, async t => {
  const { chromium } = require('playwright-core');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reading-diagram-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = await harness(dir);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: browserPath, headless: true });
  } catch (error) {
    if (/spawn EPERM/.test(error.message)) return t.skip('The runner prohibits spawning Chromium.');
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);

  await t.test('a block still streaming stays code; closed, it is drawn once and kept while the reply grows', async () => {
    const started = await page.evaluate(text => { window.harness.show(text); return performance.now(); }, flow.slice(0, -4));
    assert.deepEqual(await page.evaluate(() => [!!document.querySelector('.reading-diagram'), !!document.querySelector('.reading-code pre')]), [false, true]);
    await page.evaluate(text => window.harness.show(text), flow);
    await drawn(page);
    t.diagnostic(`first diagram drawn in ${Math.round(await page.evaluate(() => performance.now()) - started)} ms (Mermaid bundled, so no chunk load)`);
    const id = await svgId(page);
    // The same picture is back in the same commit as the new words, before any paint, and Mermaid did not draw again.
    const kept = await page.evaluate(text => { window.harness.show(text); return window.harness.inside('svg')[0]?.id; }, flow + '\n\n后面的文字');
    assert.equal(kept, id);
    const frame = await page.evaluate(() => {
      const box = document.querySelector('.reading-code');
      return { source: box.querySelector(':scope > pre').textContent, toggle: !!box.querySelector('[data-code-source]'), document: box.classList.contains('is-document') };
    });
    assert.deepEqual(frame, { source: 'flowchart LR\n  A[开始] --> B{检查}\n  B -->|通过| C[完成]\n', toggle: true, document: true });
  });

  await t.test('a diagram Mermaid cannot read stays a code block, without an error or a stray node', async () => {
    const before = await page.evaluate(() => document.body.childElementCount);
    await page.evaluate(() => window.harness.show('```mermaid\nflowchart LR\n  A -->\n```\n\n```mermaid\nflowchart LR\nZ-->Y\n```'));
    await page.waitForFunction(() => window.harness.inside('svg').length === 1);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.reading-code')].map(box => !!box.querySelector('.reading-diagram'))), [false, true]);
    assert.equal(await page.evaluate(() => document.body.childElementCount), before);
    assert.deepEqual(errors, []);
  });

  await t.test('no link, script, picture or outside load survives in a drawing', async () => {
    const evil = [
      '%%{init: {"themeCSS": ".node rect { fill: url(https://evil.example/a.png) }", "securityLevel": "loose"}}%%',
      'flowchart LR', '  A["<img src=https://evil.example/b.png onerror=alert(1)>"] --> B["<script>alert(1)</script>"]',
      '  click A "https://evil.example/c"', '  click B "javascript:alert(1)"', '  C --> D', '  click C "relative/page.html"',
    ].join('\n');
    await page.evaluate(text => window.harness.show(text), '```mermaid\n' + evil + '\n```');
    await drawn(page);
    const drawing = await page.evaluate(() => {
      const box = document.querySelector('.reading-diagram').shadowRoot;
      const attributes = [...box.querySelectorAll('*')].flatMap(node => [...node.attributes].map(({ name, value }) => `${name}=${value}`));
      const styles = [...box.querySelectorAll('style')].map(node => node.textContent);
      return { links: [...box.querySelectorAll('a[href], a[*|href]')].length, tags: box.querySelectorAll('script, image, img, foreignObject, iframe').length,
        outside: [...attributes, ...styles].filter(item => /^on|evil\.example|javascript:|relative\/page|href=[^#]/.test(item)) };
    });
    // The label's words are drawn as text; nothing in the drawing links, runs or loads.
    assert.deepEqual(drawing, { links: 0, tags: 0, outside: [] });
    const clean = await page.evaluate(() => window.harness.sanitizeDiagram('<svg viewBox="0 0 900 40" width="100%" style="max-width:900px">'
      + '<style>@import url(https://evil.example/s.css); .a { fill: url(https://evil.example/f); stroke: red } .b { fill: url(#own) } .c { fill: \\75rl(https://evil.example/e) }</style>'
      + '<a href="https://evil.example/l"><text>x</text></a><a href="#n"><text>y</text></a><image href="https://evil.example/i.png"/><foreignObject><img src="https://evil.example/o.png"></foreignObject>'
      + '<rect fill="url(https://evil.example/p)" filter="url(#own)" onload="alert(1)"/><script>alert(1)</script>'
      + '<rect style="position: fixed; z-index: 9; fill: red" data-copy-code="" data-id="e1"/></svg>'));
    assert.doesNotMatch(clean, /evil\.example|onload|<script|<image|<img|foreignObject|<a href|max-width|position|z-index|data-copy-code/);
    assert.match(clean, /style="fill: red" data-id="e1"/);
    assert.match(clean, /stroke: red/);
    assert.match(clean, /fill: url\(#own\)/);
    assert.match(clean, /filter="url\(#own\)"/);
    assert.match(clean, /<svg[^>]* width="900"[^>]* height="40"/);
  });

  await t.test('a wide diagram keeps its size and scrolls inside the reply', async () => {
    const chain = Array.from({ length: 12 }, (_, index) => `N${index}[第 ${index} 步] --> N${index + 1}`).join('\n');
    await page.evaluate(text => window.harness.show(text), '```mermaid\nflowchart LR\n' + chain + '\n```');
    await drawn(page);
    const box = await page.evaluate(() => {
      const picture = document.querySelector('.reading-diagram');
      return { reply: document.querySelector('.reading-markdown').getBoundingClientRect().width, width: picture.clientWidth, scroll: picture.scrollWidth,
        overflow: getComputedStyle(picture).overflowX };
    });
    assert.equal(box.reply, 480);
    assert.ok(box.width <= 480 && box.scroll > box.width, JSON.stringify(box));
    assert.equal(box.overflow, 'auto');
  });

  await t.test('a drawing lives in its own shadow root: the class names and ids its text chose never meet the app\'s rules', async () => {
    const rules = await page.addStyleTag({ content: '.focus-sidebar, .panel-menu, .seats-overlay, #app { display: none !important } body:has(.panel-menu) { outline: 5px solid red }' });
    await page.evaluate(text => window.harness.show(text), '```mermaid\nflowchart LR\n  A[Innocent] --> B[Diagram]\n  C[Node] --> A\n'
      + '  root[Root] --> app[App]\n  class A focus-sidebar\n  class B panel-menu\n  class C seats-overlay\n```');
    await drawn(page);
    const seen = await page.evaluate(() => ({
      app: document.querySelectorAll('.focus-sidebar, .panel-menu, .seats-overlay, #app, [id*="root"]:not(#root), [id*="app"]').length,
      outline: getComputedStyle(document.body).outlineStyle, contain: getComputedStyle(document.querySelector('.reading-diagram')).contain,
      inside: window.harness.inside('.panel-menu, .focus-sidebar').map(node => getComputedStyle(node).display),
    }));
    await page.evaluate(rules => rules.remove(), rules);
    assert.deepEqual({ ...seen, inside: seen.inside.length && seen.inside.every(display => display !== 'none') }, { app: 0, outline: 'none', contain: 'layout paint', inside: true });
  });

  await t.test('a drawing larger than a reply shows stays its source with a line saying so; a tall one scrolls in a frame capped at max(70vh, 760px)', async () => {
    await page.evaluate(text => window.harness.show(text), fences([packet, tall, sequence]));
    await page.waitForFunction(() => window.harness.inside('svg').length === 2 && document.querySelectorAll('.reading-diagram-note').length === 1);
    assert.match(await page.evaluate(() => document.querySelector('.reading-diagram-note').textContent), /这种图不在这里绘制|This kind of diagram is not drawn here/);
    await page.evaluate(text => window.harness.show(text), fences([dense(70)]));
    await page.waitForFunction(() => /这张图太大或太复杂|This diagram is too large or complex/.test(document.querySelector('.reading-diagram-note')?.textContent));
    await page.evaluate(text => window.harness.show(text), fences([packet, tall, sequence]));
    await page.waitForFunction(() => window.harness.inside('svg').length === 2);
    const frames = await page.evaluate(() => [...document.querySelectorAll('.reading-code')].map(frame => {
      const picture = frame.querySelector('.reading-diagram');
      return { note: !!frame.querySelector('.reading-diagram-note'), source: getComputedStyle(frame.querySelector('pre')).display !== 'none',
        fits: !picture || picture.clientHeight <= Math.max(Math.round(innerHeight * .7), 760), scrolls: !!picture && picture.scrollHeight > picture.clientHeight };
    }));
    assert.deepEqual(frames.map(({ note, source, fits }) => ({ note, source, fits })), [{ note: true, source: true, fits: true },
      { note: false, source: false, fits: true }, { note: false, source: false, fits: true }]);
    assert.equal(frames[2].scrolls, true);
  });

  await t.test('no diagram holds the window\'s thread for long: heavy ones are refused, the rest drawn one at a time, six a reply', async () => {
    // A reply is laid out until each of its first six diagrams is drawn or refused and two frames have passed (a moving
    // flowchart measures its drawing in the first).
    const shown = (sources, refused) => async () => {
      await page.evaluate(text => window.harness.show(text), fences(sources));
      await page.waitForFunction(([drawn, refused]) => window.harness.inside('.drawing > svg').length === drawn
        && [...document.querySelectorAll('.reading-code')].slice(0, 6).filter(frame => frame.querySelector('.reading-diagram-note')).length === refused,
      [Math.min(sources.length, 6) - refused, refused]);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await shown([flow.slice(11, -3)], 0)();
    const everyday = [sequence, pie, ...Array.from({ length: 5 }, (_, index) => `flowchart LR\n  A${index}[开始] --> B{检查}\n  B -->|通过| C[完成]\n`)];
    const cases = [['1 KB dense flowchart with line hops', [hops], 1], ['3.9 KB swimlane layout (the 5 KB one is over the bare page\'s quick layout)', [swimlanes(11)], 1],
      ['four 70×70 flowcharts', ['c', 'd', 'e', 'f'].map(prefix => dense(70, prefix)), 4], ['seven everyday diagrams', everyday, 0],
      ['the heaviest flowchart within the limits', [within('flowchart TB')], 0], ['a 70-box flowchart with 65 crossing lines', [within('flowchart TB', 7)], 0],
      ['a swimlane diagram', [within('swimlane LR', 2)], 1],
      ['the longest sequence within the limits', ['sequenceDiagram\n' + Array.from({ length: 118 }, (_, index) => `  P${index % 9}->>P${(index * 4 + 1) % 9}: 消息 ${index}\n`).join('')], 0]];
    const over = [];
    for (const [name, sources, refused] of cases) {
      const measured = await longestTask(page, shown(sources, refused));
      measured.idle = await idleTask(page, measured.span);
      t.diagnostic(`${name}: longest task ${Math.round(measured.busy)} ms, the idle page ${Math.round(measured.idle)} ms`);
      over.push(overBudget(name, measured));
    }
    // Kept drawings go back at once; the seventh diagram of a reply stays code.
    await page.evaluate(text => window.harness.show(text), fences(everyday));
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('.reading-code')].map(frame => !!frame.querySelector('.reading-diagram'))),
      [true, true, true, true, true, true, false]);
    // The thread's time is judged once every case was drawn or refused as it should be.
    assert.deepEqual(over.filter(Boolean), []);
  });

  await t.test('the diagrams past the sixth of a reply stay their source with a line saying so, in the same commit as the words', async () => {
    const eight = fences(Array.from({ length: 8 }, (_, index) => `pie title 图 ${index}\n  "通过" : ${index + 1}\n`));
    const notes = () => [...document.querySelectorAll('.reading-code')].map(frame => frame.querySelector(':scope > .reading-diagram-note + pre')?.previousSibling.textContent ?? '');
    const told = shown => { assert.deepEqual(shown.map(Boolean), [...Array(6).fill(false), true, true]); for (const note of shown.slice(6)) assert.match(note, /最多画 6 张图|at most 6 diagrams/); };
    told(await page.evaluate(`(window.harness.show(${JSON.stringify(eight)}), (${notes})())`));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg').length === 6);
    told(await page.evaluate(`(window.harness.show(${JSON.stringify(eight + '\n\n后文')}), (${notes})())`));
  });

  await t.test('a reply growing under its drawn diagrams stays at the bottom in every paint, also while its height stays the same; scrolled up it stays put, and back at the end it follows again', async () => {
    const other = await browser.newPage();
    // In the app's window reading any element's style, the page's root too, lays the whole page out: its sheets have rules that
    // follow the layout (:has(), anchors). Which rules do so changes with the browser, so here every read does.
    await other.addInitScript(() => {
      const read = window.getComputedStyle;
      window.getComputedStyle = (...asked) => { document.documentElement.getBoundingClientRect(); return read.apply(window, asked); };
    });
    await other.goto(url);
    // The conversation's own sheet makes its scroller a size container: reading a style in it lays the page out.
    await other.addStyleTag({ path: path.join(root, 'src/features/reading/reading-flow.css') });
    for (const count of [1, 3]) {
      // Each far taller drawn than as its source.
      const reply = fences(Array.from({ length: count }, (_, index) => `flowchart TB\n  ${index}甲 --> 乙 --> 丙 --> 丁 --> 戊\n`)) + '\n\n接着写：';
      await other.evaluate(text => window.harness.follow(text), reply);
      await other.waitForFunction(count => window.harness.inside('.drawing > svg').length === count, count);
      const seen = await other.evaluate(async reply => {
        // A task asked for in a frame runs once that frame is painted.
        const channel = new MessageChannel(), painted = () => new Promise(resolve => { channel.port1.onmessage = resolve; requestAnimationFrame(() => channel.port2.postMessage(0)); });
        const scroller = document.querySelector('.reading-scroll'), far = [], heights = [];
        await painted(); await painted();
        for (const more of ['', '字', '字字', '字字字', '字字字\n\n下一段', '字字字\n\n下一段接着写']) {
          window.harness.follow(reply + more); await painted();
          far.push(Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop)); heights.push(scroller.scrollHeight);
        }
        const scrolls = scroller.scrollTop > 0, wheel = async deltaY => { scroller.dispatchEvent(new WheelEvent('wheel', { deltaY })); scroller.scrollTop += deltaY; await painted(); await painted(); };
        await wheel(-100);
        const held = scroller.scrollTop, moved = [];
        for (const more of ['', '甲', '甲\n\n乙']) { window.harness.follow(reply + more); await painted(); moved.push(scroller.scrollTop - held); }
        await wheel(10000);
        window.harness.follow(reply + '甲\n\n乙\n\n丙'); await painted();
        return { far, sameLine: new Set(heights.slice(0, 4)).size, scrolls, held: held > 0, moved, again: Math.round(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) };
      }, reply);
      assert.deepEqual(seen, { far: [0, 0, 0, 0, 0, 0], sameLine: 1, scrolls: true, held: true, moved: [0, 0, 0], again: 0 }, `${count} drawn`);
    }
    await other.close();
  });

  await t.test('a member\'s report, its paths shown by their file names, draws a label with a slash from the source as written', async () => {
    const source = 'flowchart LR\nA[读写] --> B[请求/响应]\n';
    await page.evaluate(text => window.harness.show(text, 'report', 'short'), '见 src/features/app.ts\n\n' + fences([source]));
    await drawn(page);
    assert.deepEqual(await page.evaluate(() => [document.querySelector('p .reading-path-short').textContent, document.querySelector('.reading-code pre').textContent]), ['app.ts', source]);
    assert.match(await page.evaluate(() => window.harness.inside('g.node[data-id="B"]')[0].textContent), /请求\/响应/);
  });

  await t.test('a flowchart\'s boxes take their place\'s colour from the window\'s sheet, over any colour or class its text asked for', async () => {
    await page.evaluate(text => window.harness.show(text), '```mermaid\nflowchart LR\n  A[开始] --> B{检查}\n  B -->|通过| C[完成]\n  B -->|重试| A\n'
      + '  classDef hot fill:#f0f,stroke:#0f0,color:#000\n  class C hot\n  style A fill:#ff0\n  linkStyle 0 stroke:#f00\n```');
    await drawn(page);
    const boxes = await page.evaluate(() => window.harness.inside('g.node').map(node => {
      const body = getComputedStyle(node.querySelector(':scope > :is(rect, path, polygon)')), words = getComputedStyle(node.querySelector('text'));
      return { id: node.dataset.id, role: node.dataset.role, fill: body.fill, stroke: body.stroke, words: words.fill };
    }));
    const rgb = token => page.evaluate(name => { const probe = document.createElement('i'); probe.style.color = `var(${name})`; document.body.append(probe);
      const value = getComputedStyle(probe).color; probe.remove(); return value; }, token);
    assert.deepEqual(boxes.map(({ id, role }) => [id, role]), [['A', 'start'], ['B', 'decision'], ['C', 'end']]);
    assert.deepEqual(boxes.map(({ stroke }) => stroke), [await rgb('--diagram-green'), await rgb('--diagram-amber'), await rgb('--diagram-purple')]);
    assert.deepEqual(boxes.filter(({ fill, words }) => /255, 255, 0|255, 0, 255/.test(fill) || words !== boxes[0].words).map(({ id }) => id), []);
    assert.equal(boxes[0].words, await rgb('--text-1'));
    assert.equal(await page.evaluate(() => getComputedStyle(window.harness.inside('g.edge > path:not(.marker)')[0]).stroke), await rgb('--diagram-line'));
  });

  await t.test('a box\'s colour follows how its lines are drawn: names that look like a line\'s do not change it, and an unclear line leaves plain blue', async () => {
    const roles = async body => {
      await page.evaluate(text => window.harness.show(text), '```mermaid\nflowchart LR\n' + body + '\n```');
      await drawn(page);
      return page.evaluate(() => Object.fromEntries(window.harness.inside('g.node').map(node => [node.dataset.id, node.dataset.role])));
    };
    // A line named as if it ran the other way, boxes named as lines and given their class, and a link to a group.
    assert.deepEqual(await roles('  A L_B_A_0@--> B'), { A: 'start', B: 'end' });
    assert.deepEqual(await roles('  L_B_A_0\n  A --> B\n  class L_B_A_0 edge'), { L_B_A_0: 'step', A: 'start', B: 'end' });
    assert.deepEqual(await roles('  A\n  B_C\n  A_B --> C'), { A: 'step', B_C: 'step', A_B: 'start', C: 'end' });
    assert.deepEqual(await roles('  A --> G\n  subgraph G\n    b --> c\n  end'), { A: 'start', b: 'start', c: 'end' });
    // A box drawn without a shape cannot be told from empty ground: no other box is coloured by a guess.
    assert.deepEqual(await roles('  A --> B{x}\n  B --> i@{ icon: "fa:user", label: "人" }'), { A: 'step', B: 'decision', i: 'step' });
  });

  await t.test('no colour a diagram\'s own text asks for shows, in any kind that takes one; a type size it asks for stays inside its box', async () => {
    const asked = 'fill:#f9f,stroke:#f00,stroke-width:9px,color:#0f0';
    const kinds = {
      flowchart: 'flowchart LR\n  A[甲] --> B:::hot\n  B ==> E[(库)]\n  subgraph G\n    E\n  end\n'
        + `  classDef hot ${asked}\n  style A ${asked}\n  style G ${asked}\n  style New ${asked}\n  linkStyle default ${asked}`,
      state: `stateDiagram-v2\n  S1 --> S2: go\n  S2 --> [*]\n  classDef bad ${asked}\n  class S2 bad`,
      class: `classDiagram\n  class Order {\n    +int id\n  }\n  Order <|-- Back : has\n  style Order ${asked}`,
      c4: 'C4Context\n  Person(a, "甲")\n  System(b, "乙")\n  Rel(a, b, "用")\n  UpdateElementStyle(a, "#0f0", "#f9f", "#f00")',
      treemap: `treemap-beta\n"全部"\n  "甲": 10:::hot\n  "乙": 20\nclassDef hot ${asked}`,
    };
    for (const [kind, text] of Object.entries(kinds)) {
      await page.evaluate(text => window.harness.show(text), fences([text + '\n']));
      await drawn(page);
      const shown = await page.evaluate(() => window.harness.inside('.drawing > svg :is(rect, path, circle, ellipse, polygon, line, text, tspan)').flatMap(node => {
        const { fill, stroke } = getComputedStyle(node);
        return [fill, stroke].filter(colour => /rgb\((?:255, 153, 255|255, 0, 0|0, 255, 0)\)/.test(colour)).map(colour => `${node.localName} ${colour}`);
      }));
      assert.deepEqual(shown, [], kind);
      // The block's source, shown by its button and copied, stays the words the agent wrote.
      assert.equal(await page.evaluate(() => document.querySelector('.reading-code pre').textContent.trim()), text.trim());
    }
    await page.evaluate(text => window.harness.show(text), '```mermaid\nflowchart LR\n  A[一段说明] --> B\n  style A font-size:32px\n```');
    await drawn(page);
    const [box, words] = await page.evaluate(() => ['rect', 'text'].map(name => {
      const { left, right, top, bottom } = window.harness.inside(`g.node[data-id="A"] ${name}`)[0].getBoundingClientRect(); return { left, right, top, bottom }; }));
    assert.ok(words.left >= box.left && words.right <= box.right && words.top >= box.top && words.bottom <= box.bottom, JSON.stringify({ box, words }));
  });

  await t.test('words that look like a style statement are drawn, and the reviews\' blocks draw nothing of another kind', async () => {
    const seen = async text => {
      await page.evaluate(text => window.harness.show(text), fences([text]));
      await drawn(page);
      return page.evaluate(() => window.harness.inside('svg')[0].textContent);
    };
    assert.match(await seen('flowchart LR\nA -- :::ready --> B\nB -- net:::443 --> C\n'), /:::ready.*net:::443|net:::443.*:::ready/s);
    assert.match(await seen('stateDiagram-v2\nS1 --> S2\nnote right of S1\nstyle guide\nend note\n'), /style guide/);
    await page.evaluate(text => window.harness.show(text), fences(['requirementDiagram:::hot\npacket\n0-7: "PORT"\n', 'stateDiagram-v2\nmermaid { {\npacket\n0-7: "PORT"\n}\n', 'pie\n"a": 1\n']));
    await drawn(page);
    assert.deepEqual(await page.evaluate(() => [window.harness.inside('svg').length, window.harness.inside('svg')[0].textContent.includes('PORT')]), [1, false]);
  });

  await t.test('sequence, state and class diagrams share the flowchart\'s look: rounded tinted boxes, thin lines, words on a plate', async () => {
    await page.evaluate(text => window.harness.show(text), fences(['sequenceDiagram\n  participant U as 主人\n  U->>A: 发出任务\n  Note over U,A: 说明\n',
      'stateDiagram-v2\n  空闲 --> 运行: 开始\n  note right of 空闲: 说明\n', 'classDiagram\n  class 订单\n  note for 订单 "说明"\n']));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg').length === 3);
    const seen = await page.evaluate(() => {
      const probe = token => { const i = document.createElement('i'); i.style.color = `var(${token})`; document.body.append(i);
        const { color } = getComputedStyle(i); i.remove(); return color; };
      const named = { [probe('--diagram-blue')]: 'blue', [probe('--diagram-amber')]: 'amber', [probe('--border')]: 'border' };
      const look = selector => window.harness.inside(selector).map(node => { const { rx, ry, stroke, strokeWidth } = getComputedStyle(node);
        return [rx, ry, named[stroke], strokeWidth].join(' '); });
      const [plate, words] = ['.plate', '.messageText'].map(selector => window.harness.inside(selector)[0].getBoundingClientRect());
      return { actors: [...new Set(look('rect.actor'))], notes: look('rect.note, .statediagram-note > rect, .note > rect'), states: look('.statediagram-state > rect'),
        classes: look('[data-id="订单"] > rect'),
        plates: look('.plate, .edgeLabel > rect').map(line => line.split(' ').slice(2).join(' ')), life: getComputedStyle(window.harness.inside('.actor-line')[0]).strokeWidth,
        holds: plate.left < words.left && plate.right > words.right && plate.top <= words.top + 2 && plate.bottom >= words.bottom - 2 };
    });
    assert.deepEqual(seen, { actors: ['8px 8px blue 1.5px'], notes: ['8px 8px amber 1.5px', '8px auto amber 1.5px', '8px auto amber 1.5px'],
      states: ['8px auto blue 1.5px', '8px auto blue 1.5px'], classes: ['8px auto blue 1.5px'], plates: ['border 1px', 'border 1px'], life: '1px', holds: true });
  });

  await t.test('every kind of diagram paints in the theme\'s colours: nothing is left black, unpainted or in Mermaid\'s own hues', async () => {
    const kinds = [flow.slice(11, -3), sequence, pie, 'stateDiagram-v2\n  [*] --> 空闲\n  空闲 --> 运行: 开始\n  运行 --> [*]\n  note right of 空闲: 说明\n',
      'classDiagram\n  class 订单 {\n    +int 编号\n    +提交()\n  }\n  订单 <|-- 退货单\n', 'erDiagram\n  用户 ||--o{ 订单 : 下单\n  用户 {\n    string name PK\n    int age\n  }\n'];
    for (const theme of ['mono', 'light']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await page.evaluate(text => window.harness.show(text), fences(kinds));
      await page.waitForFunction(count => window.harness.inside('.drawing > svg').length === count, kinds.length);
      const unpainted = await page.evaluate(() => window.harness.inside('[fill^="var(--_"], [stroke^="var(--_"]').flatMap(node => {
        const style = getComputedStyle(node), kind = node.closest('svg').getAttribute('aria-roledescription');
        return [['fill', style.fill], ['stroke', style.stroke]].filter(([property]) => node.getAttribute(property)?.startsWith('var(--_'))
          .filter(([, value]) => value === 'rgb(0, 0, 0)' || value === 'none').map(([property]) => `${kind} ${node.localName} ${property}=${node.getAttribute(property)}`);
      }));
      assert.deepEqual(unpainted, [], theme);
      const literal = await page.evaluate(() => window.harness.inside('[fill^="#"], [stroke^="#"]').map(node => node.outerHTML.slice(0, 80)));
      assert.deepEqual(literal, [], theme);
    }
    await page.evaluate(() => { delete document.documentElement.dataset.theme; });
  });

  await t.test('a diagram is a card without a title bar, its buttons shown on hover or focus; it and a formula scroll on a solid ground', async () => {
    await page.evaluate(text => window.harness.show(text), flow + '\n\n$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$');
    await drawn(page);
    const bar = () => page.evaluate(() => {
      const frame = document.querySelector('.reading-code'), bar = frame.querySelector('.reading-code-bar');
      return { opacity: getComputedStyle(bar).opacity, title: getComputedStyle(bar.querySelector('span')).display, radius: getComputedStyle(frame).borderRadius };
    });
    await page.mouse.move(1270, 710);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.reading-code-bar')).opacity === '0');
    assert.deepEqual(await bar(), { opacity: '0', title: 'none', radius: '16px' });
    await page.hover('.reading-diagram');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.reading-code-bar')).opacity === '1');
    await page.mouse.move(1270, 710);
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.reading-code-bar')).opacity === '0');
    await page.focus('.reading-code [data-copy-code]');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.reading-code-bar')).opacity === '1');
    const grounds = await page.evaluate(() => ['.reading-diagram', '.reading-math-display'].map(selector => {
      const style = getComputedStyle(document.querySelector(selector));
      return [style.backgroundAttachment, style.backgroundColor !== 'rgba(0, 0, 0, 0)'];
    }));
    assert.deepEqual(grounds, [['local', true], ['local', true]]);
  });

  await t.test('a wide table gives its long column the width left and keeps short ones on one line; too wide, it scrolls', async () => {
    const table = '| 模块 | 负责人 | 状态 | 开始 | 结束 | 改动文件 | 测试 | 覆盖率 | 备注 |\n| --- | --- | --- | --- | --- | --- | ---: | ---: | --- |\n'
      + '| reading | 前端 | 进行中 | 2026-12-01 | 2026-12-17 | src/features/reading/reading.css | 248 | 91.2% | 宽表格横向滚动的一段很长很长的说明文字，还有更多的说明 |';
    const measure = width => page.evaluate(([text, width]) => {
      document.querySelector('.conversation-feed').style.width = `${width}px`;
      window.harness.show(text);
      const box = document.querySelector('.reading-markdown table'), cells = [...box.querySelectorAll('td')], range = document.createRange();
      const lines = cell => { range.selectNodeContents(cell); return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size; };
      return { scrolls: box.scrollWidth > box.clientWidth, short: cells.slice(0, 8).filter((_, index) => index !== 5).map(lines), notes: lines(cells[8]),
        notesWidth: cells[8].clientWidth, em: parseFloat(getComputedStyle(cells[8]).fontSize) };
    }, [table, width]);
    const wide = await measure(1200), narrow = await measure(480);
    await page.evaluate(() => { document.querySelector('.conversation-feed').style.width = '480px'; });
    assert.deepEqual([wide.scrolls, wide.short.every(lines => lines === 1), wide.notes <= 2], [false, true, true], JSON.stringify(wide));
    assert.deepEqual([narrow.scrolls, narrow.short.every(lines => lines === 1), narrow.notesWidth >= 8 * narrow.em], [true, true, true], JSON.stringify(narrow));
  });

  // Mermaid waits, as for a kind's file still loading, until the page's __load lets it go; a drawing's 5 s end when __ends says
  // so. __drawn keeps the texts Mermaid began, __rendered those it went on to draw, __cleaned how many drawings were sanitized, __scans how often a reply was read.
  let stuck;
  const hold = async other => {
    await other.addInitScript(() => {
      const wait = window.setTimeout, parse = DOMParser.prototype.parseFromString, find = Element.prototype.querySelectorAll;
      Object.assign(window, { __drawn: [], __rendered: [], __cleaned: 0, __scans: 0, __ends: [], __file: new Promise(resolve => { window.__load = resolve; }) });
      window.setTimeout = (run, ms, ...rest) => ms === 5000 ? -window.__ends.push(() => run(...rest)) : wait.call(window, run, ms, ...rest);
      DOMParser.prototype.parseFromString = function (...markup) { window.__cleaned++; return parse.apply(this, markup); };
      Element.prototype.querySelectorAll = function (selector) { if (selector.includes('reading-diagram-source')) window.__scans++; return find.call(this, selector); };
      window.__frames = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    if (!stuck) {
      const at = path.join(dir, 'stuck'), real = JSON.stringify(path.join(root, 'node_modules/mermaid/dist/index.js').replace(/\\/g, '/'));
      fs.mkdirSync(at);
      fs.writeFileSync(path.join(at, 'mermaid.js'), `import api from ${real};\nexport default { ...api,\n`
        + '  prepare: async (...asked) => { window.__drawn.push(asked[0]); await window.__file; return api.prepare(...asked); },\n'
        + '  render: (...asked) => { window.__rendered.push(asked[1]); return api.render(...asked); } };\n');
      stuck = await harness(at, { mermaid: path.join(at, 'mermaid.js') });
    }
    await other.goto(stuck);
  };

  await t.test('a drawing still unfinished after 5 s is given up: its source stays, no other is begun until it ends, and then the rest are drawn one at a time', async () => {
    const other = await browser.newPage();
    await hold(other);
    // 60 boxes and 65 links each, short enough for the page to lay the three out at once.
    const heavy = ['a', 'b', 'c'].map(name => 'flowchart TB\n' + crossing(65, at => name + at % 60));
    await other.evaluate(text => window.harness.show(text), fences(heavy));
    await other.waitForFunction(() => window.__drawn.length === 1 && window.__ends.length === 1);
    // Every 5 s that is over ends, and the window goes on for two frames, as often as there are diagrams.
    const held = await other.evaluate(async () => {
      for (let turn = 0; turn < 3; turn++) { window.__ends.splice(0).forEach(end => end()); await window.__frames(); }
      return { begun: window.__drawn.length, shown: [...document.querySelectorAll('.reading-code pre')].filter(pre => getComputedStyle(pre).display !== 'none').length };
    });
    const measured = await longestTask(other, () => other.evaluate(async () => {
      window.__cleaned = 0; window.__load();
      while (window.harness.inside('.drawing > svg').length < 2 && window.__cleaned < 3) await window.__frames();
      await window.__frames();
    }));
    t.diagnostic(`drawings begun while one is stuck: ${held.begun}; once it ends: ${await other.evaluate(() => window.__cleaned)} cleaned, longest task ${Math.round(measured.busy)} ms`);
    assert.deepEqual(held, { begun: 1, shown: 3 });
    assert.deepEqual(await other.evaluate(() => [window.__drawn.length, window.__cleaned, [...document.querySelectorAll('.reading-code')].map(frame => !!frame.querySelector('.reading-diagram'))]),
      [3, 2, [false, true, true]]);
    // The late one, read in the end, is not drawn any more.
    assert.deepEqual(await other.evaluate(() => window.__rendered), heavy.slice(1));
    // The thread's time is judged once the drawings are as they should be, then the reply is taken away for the idle page.
    measured.idle = await idleTask(other, measured.span);
    t.diagnostic(`the idle page's longest task: ${Math.round(measured.idle)} ms`);
    assert.equal(overBudget('the two drawn after the stuck one', measured), null);
    await other.close();
  });

  await t.test('a diagram whose reply has left or changed when its turn comes is not drawn, a growing reply asks once, and no reply taken away is held', async () => {
    const other = await browser.newPage();
    await hold(other);
    const chart = name => `flowchart LR\n${name} --> B\n`;
    await other.evaluate(text => window.harness.show(text), fences([chart('first')]));
    await other.waitForFunction(() => window.__drawn.length === 1);
    // While the first is stuck: 36 replies come and go, then one of six diagrams grows 42 times, its last diagram another each time.
    await other.evaluate(texts => {
      window.__gone = texts.map(text => { window.harness.show(text, 'gone'); const reply = new WeakRef(document.querySelector('.reading-markdown')); window.harness.show('', 'none'); return reply; });
    }, Array.from({ length: 36 }, (_, index) => fences([chart(`gone${index}`)])));
    const growing = Array.from({ length: 42 }, (_, index) => fences([...['p', 'q', 'r', 's', 't'].map(chart), chart(`v${index}`)]) + `\n\n${index}`);
    await other.evaluate(texts => { window.__scans = 0; for (const text of texts) window.harness.show(text, 'growing'); }, growing);
    const session = await other.context().newCDPSession(other);
    await other.evaluate(() => window.__frames());
    await session.send('HeapProfiler.collectGarbage');
    const held = await other.evaluate(() => window.__gone.filter(reply => reply.deref()).length);
    await other.evaluate(() => { window.__cleaned = 0; window.__load(); });
    await other.waitForFunction(() => window.harness.inside('.drawing > svg').length === 6);
    const seen = await other.evaluate(() => ({ ...Object.fromEntries(['drawn', 'rendered'].map(list => [list, window[`__${list}`].map(text => /(\w+) -->/.exec(text)[1])])),
      cleaned: window.__cleaned, scans: window.__scans }));
    t.diagnostic(`of 36 replies taken away ${held} held; ${seen.scans} reads of a reply for 42 updates and ${seen.drawn.length} drawings`);
    assert.deepEqual(seen.drawn, ['first', 'p', 'q', 'r', 's', 't', 'v41']);
    // The first, its reply gone while it was read, goes no further.
    assert.deepEqual([seen.rendered, seen.cleaned], [seen.drawn.slice(1), 6]);
    assert.equal(held, 0);
    assert.ok(seen.scans <= 42 + seen.drawn.length * 4, String(seen.scans));
    await other.close();
  });

  await t.test('pictures go in a frame\'s worth at a time, first drawn, in a growing reply and in one shown again; they stop with the reply, and one that cannot go in stops no other', async () => {
    const other = await browser.newPage(), thrown = [];
    other.on('pageerror', error => thrown.push(error.message));
    // A long text is parsed in a worker, which a page opened from a file cannot start. __put: the frame and length of each markup put in a picture.
    await other.addInitScript(() => {
      window.Worker = class { postMessage({ id, text }) { setTimeout(() => this.onmessage({ data: { id, html: window.harness.parse(text) } })); } };
      const { get, set } = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'innerHTML'), put = window.__put = [];
      let frame = 0;
      const count = () => { frame++; requestAnimationFrame(count); };
      count();
      Object.defineProperty(ShadowRoot.prototype, 'innerHTML', { get, set(markup) { put.push([frame, markup.length]); set.call(this, markup); } });
      window.__frames = async turns => { while (turns--) await new Promise(resolve => requestAnimationFrame(resolve)); return put.splice(0); };
    });
    await other.goto(url);
    const fields = Array.from({ length: 24 }, (_, at) => 'i ' + String.fromCharCode((at < 26 ? 65 : 97) + at % 26)).join(' ');
    const tables = 'erDiagram\n' + Array.from({ length: 16 }, (_, at) => `T${at} { ${fields} }\n`).join(''), six = fences(Array(6).fill(tables)).replaceAll('mermaid', 'mermaid static');
    const big = put => put.filter(([, length]) => length > 100_000).length;
    for (const [path, text, key] of [['first drawn', six, 'a'], ['growing', six + '\n\n后面的文字', 'a'], ['shown again', six, 'b']]) {
      // A growing reply keeps its drawn frames until the worker's layout replaces them: only its new frames count.
      await other.evaluate(([text, key]) => { window.__old = new WeakSet(document.querySelectorAll('.reading-code')); window.harness.show(text, key); }, [text, key]);
      await other.waitForFunction(() => [...document.querySelectorAll('.reading-code[data-drawn]')].filter(frame => !window.__old.has(frame)).length === 6);
      const put = await other.evaluate(() => window.__frames(1)), frames = new Map();
      for (const [frame, length] of put) frames.set(frame, (frames.get(frame) ?? 0) + length);
      assert.equal(big(put), 6, path);
      assert.ok(Math.max(...frames.values()) <= guard().LIMITS.maxOutputLength, `${path}: ${[...frames.values()]} characters by frame`);
    }
    // In the commit that shows it again: one picture is back, the others hold their places at their size, no source between.
    const held = await other.evaluate(text => {
      window.harness.show('', 'none'); window.harness.show(text, 'c');
      const size = svg => [svg.getAttribute('width'), svg.getAttribute('height')].join(), sizes = window.harness.inside('.drawing > svg').map(size);
      const back = { drawn: document.querySelectorAll('.reading-code[data-drawn]').length, places: sizes.length, sizes: new Set(sizes).size,
        sources: [...document.querySelectorAll('.reading-code pre')].filter(pre => getComputedStyle(pre).display !== 'none').length };
      window.harness.show('', 'none');
      return back;
    }, six);
    assert.deepEqual(held, { drawn: 1, places: 6, sizes: 1, sources: 0 });
    assert.equal(big(await other.evaluate(() => window.__frames(4))), 1, 'the reply was taken away after its first picture');
    await other.evaluate(([text, flow]) => { window.harness.show(text, 'd'); window.harness.show(flow, 'd'); }, [six, flow]);
    await drawn(other);
    assert.equal(big(await other.evaluate(() => window.__frames(4))), 1, 'its words changed after its first picture');

    await other.evaluate(text => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = () => { Element.prototype.attachShadow = attach; throw new Error('no shadow root'); };
      window.harness.show(text, 'e');
    }, fences(['flowchart LR\nP-->Q\n', 'flowchart LR\nR-->S\n']));
    await drawn(other);
    assert.deepEqual(await other.evaluate(() => [...document.querySelectorAll('.reading-code')].map(frame => [!!frame.querySelector('.reading-diagram'),
      getComputedStyle(frame.querySelector('pre')).display !== 'none'])), [[false, true], [true, false]]);
    assert.deepEqual(thrown, []);
    await other.close();
  });

  await t.test('a column is short by its words\' width, read no further than a long cell needs', async () => {
    const rows = (count, cell) => '| 甲 | 乙 |\n| --- | --- |\n' + Array.from({ length: count }, () => `| 十二个汉字正好不折行一二 | ${cell} |\n`).join('');
    const seen = await page.evaluate(text => {
      const next = String.prototype[Symbol.iterator]; let read = 0;
      String.prototype[Symbol.iterator] = function* () { for (const char of next.call(this) ) { if (this.length > 2000) read++; yield char; } };
      try { window.harness.show(text); } finally { String.prototype[Symbol.iterator] = next; }
      return { read, short: [...document.querySelectorAll('td')].map(cell => cell.classList.contains('is-short')) };
    }, rows(1, '长'.repeat(3000)));
    assert.deepEqual(seen.short, [true, false]);
    t.diagnostic(`characters read of a 3000-character cell: ${seen.read}`);
    assert.ok(seen.read <= 13, String(seen.read));
  });

  await t.test('a theme change draws the diagram again in that theme, keeping the old picture until then', async () => {
    await page.evaluate(text => window.harness.show(text), flow);
    await drawn(page);
    const dark = await svgId(page);
    const colours = () => page.evaluate(() => getComputedStyle(window.harness.inside('g.node > rect')[0]).fill);
    const before = await colours();
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await page.waitForFunction(id => (window.harness.inside('svg')[0]?.id ?? id) !== id, dark);
    assert.notEqual(await colours(), before);
    assert.deepEqual(errors, []);
  });

  await t.test('a diagram is drawn in the window\'s face of the moment: another with the theme, or set on the page alone', async () => {
    const other = await browser.newPage();
    await other.goto(url);
    await other.addStyleTag({ content: ':root[data-theme="light"] { --font-ui: Georgia; }' });
    const face = () => other.evaluate(() => getComputedStyle(window.harness.inside('g.node text, g.node span')[0]).fontFamily);
    const redrawn = id => other.waitForFunction(id => (window.harness.inside('svg')[0]?.id ?? id) !== id, id);
    await other.evaluate(text => window.harness.show(text), flow);
    await drawn(other);
    let id = await svgId(other);
    assert.doesNotMatch(await face(), /Georgia/);
    await other.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
    await redrawn(id);
    assert.match(await face(), /^Georgia/);
    id = await svgId(other);
    await other.evaluate(() => { document.documentElement.style.setProperty('--font-ui', 'Verdana'); });
    await other.evaluate(text => window.harness.show(text), flow + '\n\n后文');
    await redrawn(id);
    assert.match(await face(), /^Verdana/);
    await other.close();
  });
});
