const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { readCss } = require('./helpers/css-rules.cjs');
const { THEMES } = require('../src/shared/themes.ts');
const { ALIASES, DIAGRAM_SHEET, HUES, boxAt, flowRoles, isDiamond, outlinePoints, slimArrow } = require('../src/features/reading/diagram-look.ts');

const root = path.resolve(__dirname, '..');
const link = (from, to, both = false) => ({ from, to, both });
const roles = (boxes, links, decisions = []) => Object.fromEntries(flowRoles(boxes, links, new Set(decisions)));

test('a flowchart box is coloured by its place in the flow: start, end, decision, or a step', () => {
  // The owner's sample: one box splits into two that meet again.
  assert.deepEqual(roles(['A', 'B', 'C', 'D'], [link('A', 'B'), link('A', 'C'), link('B', 'D'), link('C', 'D')]),
    { A: 'start', B: 'step', C: 'step', D: 'end' });
  // A diamond decides whatever its lines; a retry leading back to the start leaves it the start.
  assert.deepEqual(roles(['A', 'C', 'D'], [link('A', 'C'), link('C', 'D'), link('C', 'A')], ['C']), { A: 'start', C: 'decision', D: 'end' });
  // A loop with no way in starts at its first box; a lone box and a box only joined to itself are steps.
  assert.deepEqual(roles(['A', 'B', 'C', 'L', 'S'], [link('A', 'B'), link('B', 'C'), link('C', 'A'), link('S', 'S')]),
    { A: 'start', B: 'step', C: 'end', L: 'step', S: 'step' });
  // A two-way or undirected line is followed from the side the flow comes from.
  assert.deepEqual(roles(['A', 'B', 'C'], [link('A', 'B'), link('B', 'C', true)]), { A: 'start', B: 'step', C: 'end' });
});

test('a line\'s boxes are read from where it is drawn, not from any name; an end at no box, or at two, names none', () => {
  const box = (id, left, top, right, bottom, frame = false) => ({ id, left, top, right, bottom, frame });
  const boxes = [box('A', 8, 80, 120, 140), box('B', 168, 10, 280, 60), box('G', 300, 0, 700, 200, true), box('c', 320, 20, 400, 60)];
  // As Mermaid draws A --> B, whatever id the text gave it: from A's edge to 7 px before B's.
  const points = outlinePoints('M120,95.63C137.5,95.63 137.5,36.5 155,36.5L161,36.5');
  assert.deepEqual([points.length, boxAt(points[0], boxes), boxAt(points.at(-1), boxes)], [5, 'A', 'B']);
  // A group is met at its border only, and a box beside that border comes first.
  assert.deepEqual([[293, 150], [500, 100], [313, 40], [140, 200]].map(point => boxAt(point, boxes)), ['G', null, 'c', null]);
  assert.equal(boxAt([124, 100], [...boxes, box('near', 130, 80, 160, 140)]), null);
  // An arc counts by where it ends.
  assert.deepEqual(outlinePoints('M-44,-15A44,6.29 0 0,1 44,-15L44,15Z'), [[-44, -15], [44, -15], [44, 15]]);
});

test('a diamond is told from Mermaid\'s other outlines; an arrowhead is slimmed and keeps its tip', () => {
  assert.equal(isDiamond('M-2.83,-79.67Q0,-82.5 2.83,-79.67L79.67,-2.83Q82.5,0 79.67,2.83L2.83,79.67Q0,82.5 -2.83,79.67L-79.67,2.83Q-82.5,0 -79.67,-2.83Z'), true);
  assert.equal(isDiamond('0,-40 60,0 0,40 -60,0'), true);
  for (const shape of ['M-72,-24.64A72,10.29 0 0,1 72,-24.64L72,24.64A72,10.29 0 0,1 -72,24.64Z', '-50,-20 50,-20 50,20 -50,20',
    '-60,0 -40,-30 40,-30 60,0 40,30 -40,30', '']) assert.equal(isDiamond(shape), false, shape);
  const slim = slimArrow('M207.41,91L196.91,97.39L196.91,84.61Z');
  assert.match(slim, /^M207\.41,91L/);
  const [, , , y1, , , , y2] = slim.match(/-?[\d.]+/g).map(Number);
  assert.ok(y1 - y2 < 97.39 - 84.61 && y1 > y2, slim);
  assert.equal(slimArrow('M0,0A2,2 0 0,0 4,4Z'), null);
});

// One of each kind the window draws, with the parts that have a colour of their own.
const samples = {
  flowchart: 'flowchart LR\n  A[开始] --> B{检查}\n  B -->|通过| C[(库)]\n  B -.-> D((圆))\n  subgraph G[组]\n    C --o E>旗]\n  end\n  D --x E',
  sequence: 'sequenceDiagram\n  autonumber\n  actor U as 主人\n  participant A as 助手\n  U->>+A: 发出\n  A-->>-U: 交回\n  Note over U,A: 说明\n  alt 是\n    A->>A: 自己\n  else 否\n    A-)U: 异步\n  end\n'
    + '  rect rgb(200,220,255)\n    U->>A: 再\n  end\n  box 组\n  participant C\n  end',
  state: 'stateDiagram-v2\n  [*] --> 空闲\n  空闲 --> 运行: 开始\n  state 运行 {\n    [*] --> 子\n    --\n    子二 --> 子三\n  }\n  state c <<choice>>\n  运行 --> c\n  state f <<fork>>\n  c --> f\n  f --> [*]\n  note right of 空闲: 说明',
  class: 'classDiagram\n  class 订单 {\n    <<interface>>\n    +int 编号\n    +提交()\n  }\n  订单 <|-- 退货单\n  订单 *-- 行 : 含\n  namespace N {\n    class X\n  }\n  note for 订单 "说明"',
  er: 'erDiagram\n  用户 ||--o{ 订单 : 下单\n  用户 {\n    string name PK "名"\n    int age FK\n  }\n  订单 }|..|{ 商品 : 含',
  gantt: 'gantt\n  title 计划\n  dateFormat YYYY-MM-DD\n  section 甲\n  已完成 :done, a1, 2026-01-01, 3d\n  进行中 :active, a2, after a1, 3d\n  普通 :a3, after a2, 4d\n  section 乙\n  关键 :crit, b1, 2026-01-02, 5d\n'
    + '  关键完成 :crit, done, b2, after b1, 2d\n  节点 :milestone, m1, 2026-01-09, 0d\n  很长很长很长很长的任务名称 :c1, 2026-01-03, 1d\n  竖线 :vert, v1, 2026-01-05, 0d',
  pie: 'pie showData title 用时分布\n' + Array.from({ length: 12 }, (_, index) => `  "第${index}项" : ${40 - index}`).join('\n'),
  mindmap: 'mindmap\n  root((中心))\n    甲\n      甲一\n    乙[方]\n    丙(圆)\n    丁))爆((\n    戊)云(\n    己{{六}}\n    庚\n    辛',
  timeline: 'timeline\n  title 时间线\n  section 一\n    2001 : 事甲 : 事乙\n    2002 : 事丙\n  section 二\n    2003 : 事丁',
  journey: 'journey\n  title 一天\n  section 上班\n    起床: 5: 我, 猫\n    通勤: 3: 我\n  section 下班\n    回家: 1: 我, 狗',
  gitGraph: 'gitGraph\n  commit\n  commit id: "重点" type: HIGHLIGHT\n  branch dev\n  commit id: "挑"\n  commit type: REVERSE tag: "v1"\n  checkout main\n  commit\n  merge dev tag: "v2"\n  branch b2\n  commit\n  checkout main\n  cherry-pick id: "挑"',
  quadrant: 'quadrantChart\n  title 象限\n  x-axis 低 --> 高\n  y-axis 少 --> 多\n  quadrant-1 一\n  quadrant-2 二\n  quadrant-3 三\n  quadrant-4 四\n  甲: [0.3, 0.6]\n  乙: [0.7, 0.2]',
  xychart: 'xychart-beta\n  title "销量"\n  x-axis ["一", "二", "三"]\n  y-axis "额" 0 --> 10\n  bar [3, 6, 9]\n  line [2, 5, 8]\n  line [1, 2, 3]',
  sankey: 'sankey-beta\na,b,10\na,c,5\nb,d,8\nc,d,3\nd,e,4\nd,f,4',
  radar: 'radar-beta\n  title 雷达\n  axis a["甲"], b["乙"], c["丙"]\n  curve x["一"]{3, 4, 5}\n  curve y["二"]{5, 2, 3}\n  max 5',
  requirement: 'requirementDiagram\n  requirement req {\n    id: 1\n    text: info\n    risk: high\n    verifymethod: test\n  }\n  element elem {\n    type: sim\n  }\n  elem - satisfies -> req',
  kanban: 'kanban\n  todo[待办]\n    a[写]@{ assigned: "甲", ticket: 12, priority: "Very High" }\n    b[测]\n  doing[进行]\n    c[改]\n  done[完成]\n    d[交]',
  C4Context: 'C4Context\n  title 系统图\n  Person(a, "用户", "说明")\n  Person_Ext(ae, "外部用户")\n  Enterprise_Boundary(g, "企业") {\n    System(b, "系统", "说明")\n    SystemDb(bd, "库")\n  }\n  System_Ext(c, "外部系统")\n  Rel(a, b, "用", "HTTPS")\n  BiRel(b, c, "互")',
  C4Container: 'C4Container\n  Person(a, "用户")\n  System_Boundary(g, "系统") {\n    Container(w, "网页", "React", "说明")\n    ContainerDb(d, "库", "SQL")\n  }\n  Container_Ext(e, "外容器", "X")\n  Rel(a, w, "用")',
  C4Component: 'C4Component\n  Container_Boundary(g, "容器") {\n    Component(w, "组件", "TS", "说明")\n    ComponentQueue(q, "队", "MQ")\n  }\n  Component_Ext(e, "外组件", "X")\n  Rel(w, q, "写")',
  C4Dynamic: 'C4Dynamic\n  Container(a, "甲", "X")\n  Component(b, "乙", "Y")\n  Rel(a, b, "一")',
  C4Deployment: 'C4Deployment\n  Deployment_Node(n, "机器", "Linux", "说明") {\n    Container(a, "甲", "X")\n  }\n  Container(b, "乙", "X")\n  Rel(a, b, "一")',
  architecture: 'architecture-beta\n  group api(cloud)[接口]\n  service db(database)[库] in api\n  service srv(server)[服务] in api\n  service net(internet)[网]\n  db:L -- R:srv\n  srv:T --> B:net',
  treemap: 'treemap-beta\n"根一"\n  "甲": 10\n  "组"\n    "乙": 20\n    "丙": 5\n"根二"\n  "丁": 10\n"根三"\n  "戊": 10',
};

test('the sheet declares every alias a drawn kind paints with, every colour a theme token, and never sets a size of type', async () => {
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({ startOnLoad: false, suppressErrorRendering: true });
  const declared = new Set([...ALIASES.matchAll(/--_([\w-]+):/g)].map(([, alias]) => alias));
  for (const [kind, text] of Object.entries(samples)) {
    const { svg } = await mermaid.render('drawing', text, { config: { theme: 'neutral' } });
    // Mermaid's own declarations of them stand in the drawing's style, which the sanitizer empties.
    const paints = [...svg.replace(/ style="[^"]*"/, '').matchAll(/var\(--_([\w-]+)/g)].map(([, alias]) => alias);
    assert.ok(paints.length, kind);
    assert.deepEqual([...new Set(paints)].filter(alias => !declared.has(alias)), [], kind);
  }
  for (const [, size] of ALIASES.matchAll(/--_(?:fs|gcs|gts): ([^;]+);/g)) assert.match(size, /^\d+px$/);
  assert.doesNotMatch(ALIASES, /#[\da-f]{3,8}\b|rgb\(/i);
  // The boxes are laid out by the sizes of their words: the sheet changes none. An entrance leaves nothing behind on the
  // boxes once in place, and nothing scales the drawing.
  assert.doesNotMatch(DIAGRAM_SHEET.replace(ALIASES, ''), /font/);
  assert.match(DIAGRAM_SHEET, /animation: enter [^;]* backwards;/);
  assert.doesNotMatch(DIAGRAM_SHEET, /\b(?:transform|scale|zoom)\s*:/);
});

const themes = readCss('src/shared/styles/themes.css');
const workbench = '.workspace-layout:not(:has(> .home-layer))';
const hex = (value, tokens) => {
  const variable = /^var\((--[\w-]+)\)$/.exec(value);
  if (variable) return hex(tokens[variable[1]], tokens);
  assert.match(value, /^#[\da-f]{6}$/i, value);
  return value.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255);
};
const mix = (ink, ground, share) => ink.map((channel, index) => channel * share + ground[index] * (1 - share));
const luminance = color => color.map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

test('in both themes, on every surface a reply stands on, a box\'s words read at 4.5:1 and its edge, lines and hues at 3:1', () => {
  for (const { id } of THEMES) {
    const theme = `:root[data-theme="${id}"]`;
    for (const tokens of [{ ...themes.rule(':root'), ...themes.rule(theme) },
      { ...themes.rule(':root'), ...themes.rule(theme), ...themes.rule(workbench), ...themes.rule(`${theme} ${workbench}`) }]) {
      const tint = parseFloat(tokens['--diagram-tint']) / 100, solid = parseFloat(tokens['--diagram-solid']) / 100, ink = hex(tokens['--text-1'], tokens);
      // The card and the app colour (a grid card and a project in focus), and your message's grey.
      for (const surface of ['--bg-card', '--bg-app', '--bg-hover']) {
        const ground = hex(tokens[surface], tokens), line = hex(tokens['--diagram-line'], tokens);
        assert.ok(contrast(line, ground) >= 3, `${id} line on ${surface}: ${contrast(line, ground).toFixed(2)}`);
        for (const hue of HUES) {
          const color = hex(tokens[`--diagram-${hue}`], tokens), where = `${id} ${hue} on ${surface}`;
          assert.ok(contrast(color, ground) >= 3, `${where}: ${contrast(color, ground).toFixed(2)}`);
          for (const [kind, share] of [['tint', tint], ['solid', solid]]) {
            const fill = mix(color, ground, share);
            assert.ok(contrast(ink, fill) >= 4.5, `${where} ${kind}: ${contrast(ink, fill).toFixed(2)}`);
          }
        }
      }
    }
  }
});

const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The reading view's Markdown on a bare page, wide enough for every sample.
async function harness(dir) {
  const at = file => JSON.stringify(path.join(root, file).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.tsx'), [
    `import { flushSync } from ${at('node_modules/react-dom/index.js')};`, `import { createRoot } from ${at('node_modules/react-dom/client.js')};`,
    `import { createElement } from ${at('node_modules/react/index.js')};`, `import { Markdown } from ${at('src/features/reading/Markdown.tsx')};`,
    ...['src/shared/styles/themes.css', 'src/shared/styles/typography.css', 'src/features/reading/reading.css'].map(file => `import ${at(file)};`),
    'const view = createRoot(document.getElementById("root"));',
    '(window as any).harness = { show: (text: string) => flushSync(() => view.render(createElement(Markdown, { text }))),',
    '  inside: (selector: string) => [...document.querySelectorAll(".reading-diagram")].flatMap(picture => [...picture.shadowRoot!.querySelectorAll(selector)]) };',
  ].join('\n'));
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' },
    build: { outDir: 'out', cssCodeSplit: false, lib: { entry: 'entry.tsx', formats: ['iife'], name: 'harness', fileName: () => 'h.js', cssFileName: 'h' } } });
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="out/h.css"><style>.reading-diagram { max-height: none !important }</style>'
    + '<body style="margin:0;background:var(--bg-card)"><div class="conversation-feed" style="width:1500px"><div id="root"></div></div><script src="out/h.js"></script>');
  return pathToFileURL(path.join(dir, 'page.html')).href;
}

// Each word's contrast against what is painted behind it: the picture without its words, and of the colours that cover a
// sixth of a word's place or more the one it reads worst on.
async function wordContrast([shot, words]) {
  const picture = await createImageBitmap(await (await fetch(shot)).blob()), canvas = new OffscreenCanvas(picture.width, picture.height), paint = canvas.getContext('2d');
  paint.drawImage(picture, 0, 0);
  const light = rgb => rgb.map(c => c / 255).map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  return words.map(({ text, ink, alpha, x, y, width, height }) => {
    const { data } = paint.getImageData(Math.round(x), Math.round(y), Math.max(1, Math.round(width)), Math.max(1, Math.round(height))), seen = new Map();
    for (let at = 0; at < data.length; at += 4) { const key = [data[at], data[at + 1], data[at + 2]].join(); seen.set(key, (seen.get(key) ?? 0) + 4); }
    const most = Math.max(...seen.values()), grounds = [...seen].filter(([, count]) => count >= Math.min(most, data.length / 6)).map(([key]) => key.split(',').map(Number));
    const ratio = Math.min(...grounds.map(ground => { const [a, b] = [light(ink.map((c, i) => c * alpha + ground[i] * (1 - alpha))), light(ground)].sort((p, q) => q - p); return (a + .05) / (b + .05); }));
    return { text, ratio };
  });
}

test('Chromium draws every kind in the theme\'s colours: no black, no colour of Mermaid\'s or the text\'s, every word at 4.5:1, words the size their boxes are', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 120000,
}, async t => {
  const { chromium } = require('playwright-core'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reading-diagram-look-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = await harness(dir);
  let browser;
  try { browser = await chromium.launch({ executablePath: browserPath, headless: true }); } catch (error) {
    if (/spawn EPERM/.test(error.message)) return t.skip('The runner prohibits spawning Chromium.');
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1500, height: 1200 } });
  await page.goto(url);
  const show = async text => {
    await page.evaluate(text => window.harness.show(text), '```mermaid static\n' + text + '\n```');
    await page.waitForFunction(() => window.harness.inside('.drawing > svg').length === 1);
  };
  const paints = selector => page.evaluate(selector => window.harness.inside(selector).map(node => { const { fill, stroke, opacity } = getComputedStyle(node); return { fill, stroke, opacity }; }), selector);

  const worst = {};
  for (const theme of ['mono', 'light']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    for (const [kind, text] of Object.entries(samples)) await t.test(`${kind}, ${theme}`, async () => {
      await show(text);
      const seen = await page.evaluate(() => {
        const origin = document.querySelector('.reading-diagram').getBoundingClientRect(), through = node => node.localName === 'svg' ? 1 : +getComputedStyle(node).opacity * through(node.parentElement);
        const words = window.harness.inside('.drawing > svg text').map(node => {
          const { x, y, width, height } = node.getBoundingClientRect(), style = getComputedStyle(node.querySelector('tspan') ?? node), [r, g, b, a = 1] = style.fill.match(/[\d.]+/g).map(Number);
          const unit = /^color\(/.test(style.fill) ? 255 : 1;
          return { text: node.textContent, ink: [r, g, b].map(c => c * unit), alpha: a * through(node) * +style.fillOpacity, x: x - origin.x, y: y - origin.y, width, height };
        }).filter(({ width }) => width);
        const own = window.harness.inside('[fill], [stroke], stop').filter(() => !window.harness.inside('svg.mermaid-architecture').length).flatMap(node => ['fill', 'stroke', 'stop-color']
          .map(name => node.getAttribute(name)).filter(value => value && !/^(?:none|url\(#.*|var\(--_.*)$/.test(value)));
        const black = window.harness.inside('.drawing > svg :is(rect, path, circle, ellipse, polygon, line, text)').filter(node => !node.closest('defs')).flatMap(node => {
          const { fill, stroke } = getComputedStyle(node); return [node.localName === 'line' ? '' : fill, stroke].filter(value => value === 'rgb(0, 0, 0)').map(() => node.outerHTML.slice(0, 120)); });
        for (const node of window.harness.inside('text')) node.style.visibility = 'hidden';
        return { words, own, black };
      });
      const shot = 'data:image/png;base64,' + (await page.locator('.reading-diagram').screenshot()).toString('base64');
      const ratios = await page.evaluate(wordContrast, [shot, seen.words]), lowest = ratios.sort((a, b) => a.ratio - b.ratio)[0];
      (worst[kind] ??= []).push(`${lowest.ratio.toFixed(2)} (${lowest.text})`);
      assert.deepEqual([seen.own, seen.black], [[], []]);
      assert.ok(lowest.ratio >= 4.5, JSON.stringify(lowest));
    });
  }
  t.diagnostic(`lowest contrast of a word, dark and light: ${JSON.stringify(worst)}`);

  await t.test('the curves, branches and actors of one drawing differ, each the colour its legend has; a slice is its legend\'s colour', async () => {
    for (const [kind, pieces, legend, count] of [['radar', '[class^="radarCurve"]', '[class^="radarLegendBox"]', 2], ['journey', 'g:not(.legend-entry) > [class^="actor-"]', '.legend-entry > circle', 3]]) {
      await show(samples[kind]);
      const strokes = async selector => [...new Set((await paints(selector)).map(({ stroke }) => stroke))].sort();
      const own = await strokes(legend);
      assert.equal(own.length, count, kind);
      assert.deepEqual(await strokes(pieces), own, kind);
    }
    await show(samples.xychart);
    assert.equal(new Set((await paints('.plot path, .plot rect')).map(({ stroke }) => stroke)).size, 3);
    await show(samples.pie);
    const slices = await paints('.pieCircle'), legend = await paints('.legend > rect');
    assert.deepEqual(slices.map(({ fill, opacity }) => [fill, opacity]), legend.map(({ fill }) => [fill, '1']));
  });

  await t.test('a look the text asks for is painted over but for the size of its words, which stay inside the box laid out for them', async () => {
    const paint = async text => { await show(text); return page.evaluate(() => window.harness.inside('.drawing > svg > g :is(rect, path, polygon, circle, text)').map(node => {
      const { fill, stroke, strokeWidth, strokeDasharray, opacity } = getComputedStyle(node); return [node.localName, fill, stroke, strokeWidth, strokeDasharray, opacity].join(' '); })); };
    const plain = 'flowchart LR\n  A[一段比较长的说明文字] --> B\n  B -.-> C\n  subgraph G\n    C\n  end', asked = 'fill:#f9f,stroke:#f00,stroke-width:9px,stroke-dasharray:0 99,opacity:0.1,color:#0f0';
    const styled = `${plain}\n  classDef hot ${asked}\n  class B hot\n  style A ${asked}\n  style G ${asked}\n  linkStyle 0 ${asked}`;
    assert.deepEqual(await paint(styled), await paint(plain));
    for (const size of [1, 32]) {
      await show(`${plain}\n  style A font-size:${size}px`);
      const { box, words, set } = await page.evaluate(() => { const [box, words] = ['rect', 'text'].map(name => window.harness.inside(`[data-id="A"] > ${name}`)[0]);
        return { box: box.getBoundingClientRect().toJSON(), words: words.getBoundingClientRect().toJSON(), set: getComputedStyle(words).fontSize }; });
      assert.equal(set, `${size}px`);
      assert.ok(words.left >= box.left && words.right <= box.right && words.top >= box.top && words.bottom <= box.bottom, JSON.stringify({ size, box, words }));
    }
  });

  await t.test('today\'s line of a gantt chart stops at every word it would cross, in both themes: a milestone\'s name, a bar\'s, a date', async () => {
    await page.clock.setFixedTime(new Date(2026, 11, 9, 20));
    for (const theme of ['mono', 'light']) {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
      await show('gantt\n  title 计划\n  dateFormat YYYY-MM-DD\n  section 发布\n  界面 :a1, 2026-12-01, 4d\n  今天的里程碑 :milestone, m1, 2026-12-09, 0d\n  接口联调 :2026-12-07, 5d\n  收尾 :2026-12-12, 4d');
      const { lines, words } = await page.evaluate(() => Object.fromEntries(Object.entries({ lines: '.today > line', words: 'text' }).map(([name, selector]) =>
        [name, window.harness.inside(selector).map(node => { const { left, right, top, bottom } = node.getBoundingClientRect(); return { text: node.textContent, left, right, top, bottom }; })])));
      const x = lines[0].left, under = words.filter(word => word.left < x && word.right > x);
      for (const name of [/^今天的里程碑$/, /^接口联调$/, /^2026-12-/]) assert.ok(under.some(({ text }) => name.test(text)), `${name}: ${JSON.stringify({ x, words })}`);
      // A word's box has about 2px of air over and under its letters.
      assert.deepEqual(under.filter(word => lines.some(line => line.top < word.bottom - 2 && line.bottom > word.top + 2)).map(({ text }) => text), [], theme);
      const shown = lines.reduce((sum, { top, bottom }) => sum + bottom - top, 0);
      assert.ok(shown > 50, `${shown}px of the line left`);
    }
  });
});
