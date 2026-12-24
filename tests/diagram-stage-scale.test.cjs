const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const root = path.resolve(__dirname, '..');
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The reading view's Markdown in a card on a bare page.
async function harness(dir) {
  const at = file => JSON.stringify(path.join(root, file).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.tsx'), [
    `import { flushSync } from ${at('node_modules/react-dom/index.js')};`, `import { createRoot } from ${at('node_modules/react-dom/client.js')};`,
    `import { createElement } from ${at('node_modules/react/index.js')};`, `import { Markdown } from ${at('src/features/reading/Markdown.tsx')};`,
    `import { diagramStageState } from ${at('src/features/reading/diagram-stage.ts')};`,
    ...['src/shared/styles/themes.css', 'src/shared/styles/typography.css', 'src/features/reading/reading.css'].map(file => `import ${at(file)};`),
    'const view = createRoot(document.getElementById("root"));',
    '(window as any).harness = { state: diagramStageState, show: (text: string) => flushSync(() => view.render(createElement(Markdown, { text }))) };',
  ].join('\n'));
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' },
    build: { outDir: 'out', cssCodeSplit: false, lib: { entry: 'entry.tsx', formats: ['iife'], name: 'harness', fileName: () => 'h.js', cssFileName: 'h' } } });
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="out/h.css">'
    + '<body style="margin:0;background:var(--bg-card)"><div class="conversation-feed" style="width:640px"><div id="root"></div></div><script src="out/h.js"></script>');
  return pathToFileURL(path.join(dir, 'page.html')).href;
}

const FLOW = '```mermaid\nflowchart TD\n  A[收到需求] --> B{信息够吗}\n  B -->|够| C((派给开发))\n  B -->|不够| D(问主人)\n  D --> B\n```';

// The layer over the flowchart: how far it reaches past the drawing on each side, the shadow under each box, its picture.
const look = () => {
  const { shadowRoot } = document.querySelector('.reading-diagram'), canvas = shadowRoot.querySelector('canvas'), paint = canvas.getContext('2d');
  const over = canvas.getBoundingClientRect(), drawn = shadowRoot.querySelector('.drawing > svg').getBoundingClientRect();
  const shadows = [...shadowRoot.querySelectorAll('.nodes > .node')].map(node => {
    const box = node.querySelector('rect, circle, path, polygon').getBoundingClientRect();
    return paint.getImageData((box.left + box.width / 2 - over.left) * devicePixelRatio, (box.bottom + 2 - over.top) * devicePixelRatio, 1, 1).data[3] > 4;
  });
  return { sides: [drawn.left - over.left, drawn.top - over.top, over.right - drawn.right, over.bottom - drawn.bottom].map(Math.round), shadows, picture: canvas.toDataURL() };
};

// Nothing the product gives up on a slow machine is given up here: a drawing's 5 s never end, and a frame costs nothing by the
// page's clock. Every frame is of one moment, so the lights stand still. __seen keeps what the layer's steps came to.
const steady = () => {
  const wait = window.setTimeout, now = performance.now.bind(performance), request = window.requestAnimationFrame.bind(window), context = HTMLCanvasElement.prototype.getContext;
  const seen = window.__seen = { mermaid: 'not asked', webgl: 'not asked', frames: 0 };
  let frame;
  window.setTimeout = (run, ms, ...rest) => { if (ms !== 5000) return wait.call(window, run, ms, ...rest); seen.mermaid = 'asked'; return -1; };
  performance.now = () => frame ?? now();
  window.requestAnimationFrame = run => request(() => { frame = now(); seen.frames++; try { run(5e6); } finally { frame = undefined; } });
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    const made = context.call(this, kind, ...rest);
    if (kind === 'webgl2') { seen.webgl = made ? 'given' : 'refused'; this.addEventListener('webglcontextlost', () => { seen.webgl = 'lost'; }); }
    return made;
  };
};
// The step a layer still empty stopped at, with what each step came to.
const stoppedAt = () => {
  const picture = document.querySelector('.reading-diagram'), canvas = picture?.shadowRoot.querySelector('canvas');
  const step = !picture ? 'the flowchart is not drawn' : !canvas ? 'the flowchart is drawn, its layer not made' : 'the layer is made, nothing painted on it';
  return `${step}: ${JSON.stringify({ ...window.__seen, ...window.harness.state(), focus: document.hasFocus(), shown: document.visibilityState, width: picture?.getBoundingClientRect().width })}`;
};

test('Chromium lays a flowchart\'s moving layer over it alike, whether it is first seen at rest or in a card scaled on its way open', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 90000,
}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diagram-stage-scale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const url = await harness(dir);
  let browser;
  try { browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true }); } catch (error) {
    if (/spawn EPERM/.test(error.message)) return t.skip('The runner prohibits spawning Chromium.');
    throw error;
  }
  t.after(() => browser.close());
  // Each card has a page, and so a first reading, of its own.
  const seenIn = async transform => {
    const page = await browser.newPage({ deviceScaleFactor: 1.25 }), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(steady);
    await page.goto(url);
    await page.evaluate(([text, transform]) => { document.querySelector('.conversation-feed').style.transform = transform; window.harness.show(text); }, [FLOW, transform]);
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.reading-diagram')?.shadowRoot.querySelector('canvas');
      return canvas?.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some(Boolean);
    }).catch(async error => { throw new Error([`Card ${transform || 'at rest'}: ${await page.evaluate(stoppedAt)}`, ...errors].join('\n'), { cause: error }); });
    await page.evaluate(() => { document.querySelector('.conversation-feed').style.transform = ''; });
    const seen = await page.evaluate(look);
    await page.close();
    return seen;
  };
  const rest = await seenIn('');
  assert.deepEqual([rest.sides, rest.shadows], [[12, 12, 12, 12], [true, true, true, true]]);
  // A card on its way open is scaled by its own measure each way.
  const scaled = await seenIn('scale(.4, .6)');
  assert.deepEqual([scaled.sides, scaled.shadows], [rest.sides, rest.shadows]);
  assert.ok(scaled.picture === rest.picture, 'the layer paints the same shadows and lights');
});
