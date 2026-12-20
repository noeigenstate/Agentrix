const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { prepareDiagram } = require('../src/features/reading/diagram-guard.ts');
const { loadMermaid, renderDiagram } = require('../src/features/reading/markdown-diagram.ts');

const root = path.resolve(__dirname, '..');
// What the default window's card leaves a drawing, and the type of a reply's first heading (px).
const CARD = 547, HEADING = 18;
const gantt = (first, second) => `gantt\n  title 计划\n  dateFormat YYYY-MM-DD\n  section 开发\n  界面 :a1, 2026-12-01, ${first}d\n  接口 :after a1, ${second}d`;
const charts = {
  pie: 'pie title 时间分布\n  "编码" : 45\n  "测试" : 30\n  "沟通" : 25',
  gantt: gantt(5, 3),
  sequence: 'sequenceDiagram\n  主人->>总指挥: 派任务\n  总指挥->>开发: 分派\n  开发-->>总指挥: 交回\n  总指挥-->>主人: 汇报',
  xychart: 'xychart-beta\n  title "销量"\n  x-axis "月" ["一", "二", "三"]\n  y-axis "额" 0 --> 10\n  bar [3, 6, 9]',
  quadrant: 'quadrantChart\n  title 象限\n  x-axis 低 --> 高\n  y-axis 少 --> 多\n  quadrant-1 一\n  甲: [0.3, 0.6]',
  radar: 'radar-beta\n  title 雷达\n  axis a["甲"], b["乙"], c["丙"]\n  curve x["一"]{3, 4, 5}\n  max 5',
  sankey: 'sankey-beta\na,b,10\na,c,5\nb,d,8',
};

test('an everyday chart is drawn no wider than a reply\'s card, its type from 10px to a heading\'s', async () => {
  const api = await loadMermaid();
  for (const [kind, text] of Object.entries(charts)) {
    const { svg } = await renderDiagram(api, prepareDiagram(text), 'sans-serif');
    const width = Number(/viewBox="\S+ \S+ (\S+)/.exec(svg)[1]), sizes = [...svg.matchAll(/ font-size="([\d.]+)"/g)].map(([, size]) => Number(size));
    assert.ok(width <= CARD, `${kind}: ${width} wide`);
    assert.deepEqual(sizes.filter(size => size < 10 || size > HEADING), [], kind);
  }
  const { svg } = await renderDiagram(api, prepareDiagram(charts.pie), 'sans-serif');
  assert.deepEqual([...new Set([...svg.matchAll(/<text class="slice"[^>]* font-size="(\d+)"|<text fill="var\(--_plc\)" font-size="(\d+)"/g)].map(match => match[1] ?? match[2]))], ['14']);
});

const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The reading view's Markdown on a bare page.
async function harness(dir) {
  const at = file => JSON.stringify(path.join(root, file).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.tsx'), [
    `import { flushSync } from ${at('node_modules/react-dom/index.js')};`, `import { createRoot } from ${at('node_modules/react-dom/client.js')};`,
    `import { createElement } from ${at('node_modules/react/index.js')};`, `import { Markdown } from ${at('src/features/reading/Markdown.tsx')};`,
    `import { applyTheme } from ${at('src/shared/themes.ts')};`,
    ...['src/shared/styles/themes.css', 'src/shared/styles/typography.css', 'src/features/reading/reading.css'].map(file => `import ${at(file)};`),
    'const view = createRoot(document.getElementById("root"));',
    '(window as any).harness = { applyTheme, show: (text: string) => flushSync(() => view.render(createElement(Markdown, { text }))) };',
  ].join('\n'));
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' },
    build: { outDir: 'out', cssCodeSplit: false, lib: { entry: 'entry.tsx', formats: ['iife'], name: 'harness', fileName: () => 'h.js', cssFileName: 'h' } } });
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="out/h.css">'
    + '<body style="margin:0;background:var(--bg-card)"><div class="conversation-feed"><div id="root"></div></div><script src="out/h.js"></script>');
  return pathToFileURL(path.join(dir, 'page.html')).href;
}

// The one drawing shown, in a column this wide: its card, its scroller, its title and the words of its date axis.
const measure = column => {
  document.querySelector('.conversation-feed').style.width = `${column}px`;
  const picture = document.querySelector('.reading-diagram'), svg = picture.shadowRoot.querySelector('svg'), view = picture.getBoundingClientRect();
  const title = [...svg.querySelectorAll('text')].find(node => /^(?:时间分布|计划)$/.test(node.textContent))?.getBoundingClientRect();
  const dates = [...svg.querySelectorAll('.grid > .tick > text')].map(node => node.getBoundingClientRect());
  return { inside: picture.closest('.reading-code').getBoundingClientRect().right <= column && document.documentElement.scrollWidth <= innerWidth,
    fits: picture.scrollWidth <= picture.clientWidth, scale: svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
    titled: !title || (title.left >= view.left && title.right <= view.right), dates: dates.length,
    clear: dates.every((date, at) => !at || date.left > dates[at - 1].right), ink: getComputedStyle(svg.querySelector('text')).fill };
};

test('Chromium shows charts whole in a reply\'s card and at full size in a narrow one, in both themes', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 90000,
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diagram-size-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = await harness(dir);
  let browser;
  try { browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true }); } catch (error) {
    if (/spawn EPERM/.test(error.message)) return t.skip('The runner prohibits spawning Chromium.');
    throw error;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
  await page.goto(url);
  const drawnIn = theme => page.waitForFunction(theme => document.querySelector('.reading-code')?.dataset.drawn?.startsWith(`${theme}\n`), theme);
  const show = async text => {
    await page.evaluate(text => { window.harness.applyTheme('mono'); window.harness.show(text); }, '```mermaid\n' + text + '\n```');
    await drawnIn('mono');
  };
  for (const [kind, text] of Object.entries({ ...charts, 'two-week gantt': gantt(5, 9), 'two-year gantt': gantt(300, 400) })) await t.test(kind, async () => {
    await show(text);
    const dark = {};
    for (const column of [360, CARD + 34, 1100]) {
      const seen = dark[column] = await page.evaluate(measure, column);
      assert.deepEqual({ ...seen, fits: column === 360 || seen.fits, dates: 0, ink: '' },
        { inside: true, fits: true, scale: 1, titled: true, dates: 0, clear: true, ink: '' }, `${column}: ${JSON.stringify(seen)}`);
      assert.ok(!/gantt/.test(kind) || seen.dates >= 3, `${seen.dates} dates`);
    }
    await page.evaluate(() => window.harness.applyTheme('light'));
    await drawnIn('light');
    const light = await page.evaluate(measure, 1100);
    assert.notEqual(light.ink, dark[1100].ink);
    assert.deepEqual({ ...light, ink: '' }, { ...dark[1100], ink: '' });
  });
});
