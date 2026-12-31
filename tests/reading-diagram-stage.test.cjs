const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { githubActions } = require('../scripts/clipboard-policy.cjs');
const { readingMarked } = require('../src/features/reading/markdown-escape.ts');
const { timeoutScale } = require('../scripts/wait.mjs');

const root = path.resolve(__dirname, '..');

test('```mermaid static marks the block still; three.js is pinned and loaded only by the moving layer', () => {
  assert.match(readingMarked.parse('```mermaid static\nflowchart LR\nA-->B\n```'), /^<pre class="reading-diagram-source reading-diagram-still"><code class="language-mermaid">/);
  assert.match(readingMarked.parse('```mermaid\nflowchart LR\nA-->B\n```'), /^<pre class="reading-diagram-source"><code/);
  assert.doesNotMatch(readingMarked.parse('```mermaid static\nA-->B'), /reading-diagram-source/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.devDependencies.three, /^\d+\.\d+\.\d+$/);
  const sources = fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter(name => /\.tsx?$/.test(name))
    .map(name => [path.basename(name), fs.readFileSync(path.join(root, 'src', name), 'utf8')]);
  assert.deepEqual(sources.filter(([, text]) => /from 'three'/.test(text)).map(([name]) => name).sort(), ['diagram-layers-gl.ts', 'diagram-stage-gl.ts']);
  assert.deepEqual(sources.filter(([, text]) => /^import (?!type)[^;]*'\.\/diagram-(?:layers|stage)-gl\.ts'/m.test(text)).map(([name]) => name), ['diagram-stage-gl.ts']);
  assert.deepEqual(sources.filter(([, text]) => text.includes("import('./diagram-stage-gl.ts')")).map(([name]) => name), ['diagram-stage.ts']);
});

const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));

// The reading view's Markdown and the stage's state, bundled into one script for a bare page with room to scroll away.
async function harness(dir) {
  const at = file => JSON.stringify(path.join(root, file).replace(/\\/g, '/'));
  fs.writeFileSync(path.join(dir, 'entry.tsx'), [
    `import { flushSync } from ${at('node_modules/react-dom/index.js')};`,
    `import { createRoot } from ${at('node_modules/react-dom/client.js')};`,
    `import { createElement } from ${at('node_modules/react/index.js')};`,
    `import { Markdown } from ${at('src/features/reading/Markdown.tsx')};`,
    `import { diagramStageState } from ${at('src/features/reading/diagram-stage.ts')};`,
    ...['src/shared/styles/themes.css', 'src/shared/styles/typography.css', 'src/features/reading/reading.css'].map(file => `import ${at(file)};`),
    'const view = createRoot(document.getElementById("root"));',
    '(window as any).harness = { state: diagramStageState, show: (text: string) => flushSync(() => view.render(createElement(Markdown, { text }))),',
    '  inside: (selector: string) => [...document.querySelectorAll(".reading-diagram")].flatMap(picture => [...picture.shadowRoot!.querySelectorAll(selector)]) };',
  ].join('\n'));
  const { build } = await import(pathToFileURL(path.join(root, 'node_modules/vite/dist/node/index.js')).href);
  const { default: react } = await import(pathToFileURL(path.join(root, 'node_modules/@vitejs/plugin-react/dist/index.js')).href);
  await build({ configFile: false, root: dir, logLevel: 'silent', plugins: [react()], define: { 'process.env.NODE_ENV': '"production"' },
    build: { outDir: 'out', cssCodeSplit: false, lib: { entry: 'entry.tsx', formats: ['iife'], name: 'harness', fileName: () => 'h.js', cssFileName: 'h' } } });
  fs.writeFileSync(path.join(dir, 'page.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="out/h.css">'
    + '<body style="margin:0;background:var(--bg-card)"><div class="conversation-feed" style="width:640px"><div id="root"></div></div>'
    + '<div style="height:3000px"></div><script src="out/h.js"></script>');
  return pathToFileURL(path.join(dir, 'page.html')).href;
}

// Counts every WebGL context the page makes; with __noWebgl set, the browser has none to give.
function countContexts() {
  const made = window.__contexts = [], original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
    if (/webgl/.test(kind) && window.__noWebgl) return null;
    const context = original.call(this, kind, ...rest);
    if (/webgl/.test(kind) && context && !made.includes(context)) made.push(context);
    return context;
  };
}

// What a frame costs by the page's clock is __frameCost ms (none unless a test sets it), however slow the machine paints: a
// layer whose frames pass the product's budget goes still for good, which every test here but the budget's own must not meet.
function frameClock() {
  const now = performance.now.bind(performance), request = window.requestAnimationFrame.bind(window);
  let frame;
  window.__frameCost = 0;
  performance.now = () => frame === undefined ? now() : (frame += window.__frameCost);
  window.requestAnimationFrame = run => request(at => { frame = now(); try { run(at); } finally { frame = undefined; } });
}

// Groups of ten labelled boxes and lines crossing between them, three a row.
const steps = Array.from({ length: 30 }, (_, index) => `n${index}`);
const crossing = (groups, rows) => '```mermaid\nflowchart TB\n' + Array.from({ length: groups }, (_, group) => `subgraph G${group}\n`
  + steps.slice(group * 10, group * 10 + 10).map(step => `  ${step}[步骤 ${step.slice(1)}]\n`).join('') + 'end\n').join('')
  + Array.from({ length: rows }, (_, row) => [row, row * 37 + 11, row * 53 + 29, row * 17 + 5].map(at => steps[at % (groups * 10)]).join(' --> ') + '\n').join('') + '```';
// The security check's reply: five flowcharts, each a chain of 24 boxes and three long lines back over it (1000 points read).
const chain = prefix => '```mermaid\nflowchart LR\n' + steps.slice(0, 23).map((_, index) => `${prefix}${index}-->${prefix}${index + 1}\n`).join('')
  + [23, 22, 21].map(index => `${prefix}0-->${prefix}${index}\n`).join('') + '```';
// Counts the points read, in all and at most in one turn of the window's thread; each takes 50 µs of the page's clock, so
// how much one turn reads does not hang on the machine.
function countReads() {
  const now = performance.now.bind(performance), read = SVGGeometryElement.prototype.getPointAtLength, channel = new MessageChannel();
  const reads = window.__reads = { all: 0, turn: 0, most: 0 };
  channel.port1.onmessage = () => { reads.turn = 0; };
  performance.now = () => now() + reads.all * .05;
  SVGGeometryElement.prototype.getPointAtLength = function (at) {
    if (!reads.turn) channel.port2.postMessage(0);
    reads.all++; reads.most = Math.max(reads.most, ++reads.turn);
    return read.call(this, at);
  };
}
// The longest task (ms) of the window's thread in a Chromium trace, by the CPU time the thread spent on it (tdur) less the
// garbage collections in it: a busy runner keeping the thread off its core, or a collection falling in the task, makes it
// no longer. An event too short to carry its thread's time counts by the clock (dur).
function longestTask({ traceEvents: events }) {
  const main = new Set(events.filter(event => event.name === 'thread_name' && event.args.name === 'CrRendererMain').map(event => `${event.pid}:${event.tid}`));
  const named = pattern => events.filter(event => event.ph === 'X' && pattern.test(event.name) && main.has(`${event.pid}:${event.tid}`)).sort((a, b) => a.ts - b.ts);
  const spent = event => event.tdur ?? event.dur, collections = named(/^(?:MinorGC|MajorGC)$/);
  return named(/RunTask$/).reduce((longest, task) => {
    let own = spent(task), after = task.ts;
    // A collection inside another one is counted with it.
    for (const gc of collections) {
      if (gc.pid === task.pid && gc.tid === task.tid && gc.ts >= after && gc.ts < task.ts + task.dur) { own -= spent(gc); after = gc.ts + gc.dur; }
    }
    return Math.max(longest, own / 1000);
  }, 0);
}
const flow = name => `\`\`\`mermaid\nflowchart LR\n  A[${name}开始] --> B{检查}\n  B -->|通过| C[完成]\n  B -->|失败| A\n\`\`\``;
const moving = page => page.waitForFunction(() => window.harness.state().scenes > 0 && window.harness.inside('.reading-diagram-stage:not([hidden])').length);
const still = page => page.waitForFunction(() => !window.harness.state().running && !window.harness.inside('.reading-diagram-stage:not([hidden])').length
  && !document.querySelector('.reading-diagram.is-entering') && window.harness.inside('.drawing > svg').every(svg => !svg.style.translate));

test('Chromium moves flowcharts on one shared WebGL context and keeps them still whenever they should be', {
  skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath,
  timeout: 120000,
}, async t => {
  const { chromium } = require('playwright-core');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reading-diagram-stage-'));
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
  const open = async (before = () => {}) => {
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(countContexts); await page.addInitScript(frameClock); await page.addInitScript(before);
    await page.goto(url);
    return { page, errors };
  };

  await t.test('three flowcharts move on one context; a growing reply neither measures nor builds them again', async () => {
    const { page, errors } = await open();
    const text = [flow('一'), flow('二'), flow('三')].join('\n\n');
    await page.evaluate(text => window.harness.show(text), text);
    await moving(page);
    await page.waitForFunction(() => window.harness.state().scenes === 3);
    const built = await page.evaluate(() => window.harness.state());
    assert.deepEqual([built.contexts, built.layouts, built.scenes], [1, 3, 3]);
    // Each new layout of the growing reply has its moving layer back in the same commit, before any paint.
    const kept = await page.evaluate(text => [1, 2, 3].map(round => {
      window.harness.show(text + '\n\n后文'.repeat(round));
      return window.harness.inside('.reading-diagram-stage:not([hidden])').length;
    }), text);
    assert.deepEqual(kept, [3, 3, 3]);
    // Pointed at it runs however long the page took; left, all come to rest with their layers in place.
    await page.mouse.move(100, 60);
    await page.waitForFunction(() => window.harness.state().running);
    await page.mouse.move(1000, 10);
    await page.waitForFunction(() => !window.harness.state().running && window.harness.inside('.reading-diagram-stage:not([hidden])').length === 3);
    const after = await page.evaluate(() => [window.harness.state(), window.__contexts.length, document.querySelector('.reading-code pre').textContent]);
    assert.deepEqual([after[0].layouts, after[0].scenes, after[1]], [3, 3, 1]);
    assert.equal(after[2], 'flowchart LR\n  A[一开始] --> B{检查}\n  B -->|通过| C[完成]\n  B -->|失败| A\n');
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('off screen, in the background or hidden it stops and shows the still drawing; back in view it moves again', async () => {
    const { page } = await open();
    await page.evaluate(text => window.harness.show(text), flow('四'));
    await moving(page);
    await page.evaluate(() => window.scrollTo(0, 2500));
    await still(page);
    await page.evaluate(() => window.scrollTo(0, 0));
    await moving(page);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await still(page);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await moving(page);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.hasFocus = () => false; // One with the focus is drawn whatever Chromium says (src/shared/seen.ts).
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await still(page);
    await page.close();
  });

  await t.test('mermaid static, another kind of diagram, motion off, reduced motion and the compatible renderer stay still', async () => {
    const { page, errors } = await open();
    await page.evaluate(() => window.harness.show('```mermaid static\nflowchart LR\nA-->B\n```\n\n```mermaid\nsequenceDiagram\nA->>B: 你好\n```'));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg').length === 2);
    assert.deepEqual(await page.evaluate(() => [window.__contexts.length, window.harness.inside('.reading-diagram-stage').length]), [0, 0]);
    for (const [stop, go] of [
      [() => { document.documentElement.dataset.motion = 'off'; }, () => { delete document.documentElement.dataset.motion; }],
      [() => { document.documentElement.dataset.renderer = 'dom'; }, () => { delete document.documentElement.dataset.renderer; }],
    ]) {
      await page.evaluate(stop);
      await page.evaluate(text => window.harness.show(text), flow('五'));
      await still(page);
      await page.evaluate(go);
      await moving(page);
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await still(page);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('the moving layer reads a flowchart\'s lines in one short task; one whose lines are too long to read stays still', async () => {
    const { page, errors } = await open();
    // Mermaid, WebGL and the painter are made by a first diagram; then Chromium's trace records the window's tasks, the
    // longest no more than 100 ms on a desk machine, times the runner's scale.
    await page.evaluate(text => window.harness.show(text), flow('九'));
    await moving(page);
    await browser.startTracing(page, { categories: ['toplevel', 'devtools.timeline'] });
    // Long lines are read coarser, so 30 crossing lines of about 8000 px still move; 60 between 30 boxes are too long.
    for (const [rows, layouts] of [[4, 2], [10, 3]]) {
      await page.evaluate(text => window.harness.show(text), crossing(1, rows));
      await page.waitForFunction(layouts => window.harness.state().layouts === layouts, layouts);
      await moving(page);
    }
    const longest = longestTask(JSON.parse(await browser.stopTracing()));
    t.diagnostic(`10 boxes, 12 then 30 crossing lines moving: longest task ${longest.toFixed(1)} ms of the window's thread`);
    assert.ok(longest < 100 * timeoutScale, `${longest} ms`);
    await page.evaluate(text => window.harness.show(text), crossing(3, 20));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg .node').length === 30);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await page.evaluate(() => [window.harness.state().layouts, window.harness.inside('.reading-diagram-stage:not([hidden])').length]), [3, 0]);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('however many flowcharts come into view at once, each turn reads a little and the rest stay still drawings until theirs', async () => {
    const { page, errors } = await open(countReads);
    const reads = () => page.evaluate(() => ({ ...window.__reads, ...window.harness.state() }));
    const clear = () => page.evaluate(() => { Object.assign(window.__reads, { turn: 0, most: 0 }); });
    await page.evaluate(text => window.harness.show(text), flow('十'));
    await moving(page);
    // Back in front: none was read while the window was behind, and the focus event itself reads nothing.
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.evaluate(text => window.harness.show(text), [...'abcde'].map(chain).join('\n\n'));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg').length === 5);
    await clear();
    const before = await reads(), atFocus = await page.evaluate(() => { window.dispatchEvent(new Event('focus')); return { ...window.__reads, moving: window.harness.state().moving }; });
    assert.deepEqual([atFocus.all, atFocus.moving], [before.all, 0]);
    await page.evaluate(() => window.scrollTo(0, 100));
    await page.waitForFunction(scenes => window.harness.state().scenes > scenes + 1, before.scenes);
    const focused = await reads();
    t.diagnostic(`back in front: ${focused.all - before.all} points read, at most ${focused.most} a turn`);
    // 4 ms a turn at 50 µs a point, and the eight points begun in it.
    assert.ok(focused.most <= 88, String(focused.most));
    // Scrolled into view together.
    await page.evaluate(() => window.scrollTo(0, 2500));
    await still(page);
    await page.evaluate(text => window.harness.show(text), [...'fghij'].map(chain).join('\n\n'));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg [data-id="j0"]').length);
    await clear(); await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForFunction(scenes => window.harness.state().scenes > scenes + 1, focused.scenes);
    const scrolled = await reads();
    t.diagnostic(`scrolled into view: at most ${scrolled.most} points a turn`);
    assert.ok(scrolled.most <= 88, String(scrolled.most));
    // A reply growing under a flowchart half read: its new picture is read on from there, never from the start.
    // The count starts once the flowchart before it is painted too: its layer is in place a frame before its picture is built.
    const scenes = await page.evaluate(text => { const { scenes } = window.harness.state(); window.harness.show(text); return scenes; }, flow('末'));
    await page.waitForFunction(scenes => window.harness.state().scenes === scenes + 1 && window.harness.inside('.drawing > svg').length === 1, scenes);
    const start = await reads();
    await page.evaluate(text => window.harness.show(text), chain('k'));
    for (let round = 1; round <= 3; round++) {
      await page.waitForFunction(all => window.__reads.all >= all, start.all + round * 200);
      await page.evaluate(([text, round]) => window.harness.show(text + '\n\n后文'.repeat(round)), [chain('k'), round]);
    }
    await page.waitForFunction(scenes => window.harness.state().scenes === scenes + 1, start.scenes);
    const grown = await reads();
    assert.equal(grown.layouts, start.layouts + 1);
    assert.ok(grown.all - start.all <= 1000, String(grown.all - start.all));
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('at any scale of the screen a wide flowchart moves, its layer at most 4096 device pixels long and stretched over the drawing and its margin', async () => {
    const { page, errors } = await open(), device = await page.context().newCDPSession(page);
    // As with the window's zoom, the page's width changes too.
    const scale = deviceScaleFactor => device.send('Emulation.setDeviceMetricsOverride', { width: 1300 - Math.round(deviceScaleFactor * 10), height: 720, deviceScaleFactor, mobile: false });
    await scale(1.5);
    await page.evaluate(text => window.harness.show(text), chain('s'));
    await moving(page);
    // A change of scale alone gives the moving layer its new size.
    for (const ratio of [1.5, 1, 4, 1.5]) {
      await scale(ratio);
      const layer = await page.waitForFunction(ratio => {
        const [canvas] = window.harness.inside('.reading-diagram-stage:not([hidden])'), [svg] = window.harness.inside('.drawing > svg');
        if (devicePixelRatio !== ratio || !canvas) return false;
        const over = canvas.getBoundingClientRect(), drawn = svg.getBoundingClientRect(), size = Math.min(Math.round(over.width * ratio), 4096);
        return Math.abs(canvas.width - size) <= 1 && { width: drawn.width, sides: [drawn.left - over.left, drawn.top - over.top, over.right - drawn.right, over.bottom - drawn.bottom].map(Math.round),
          even: Math.abs(canvas.width / over.width - canvas.height / over.height) < .01, scrolls: document.querySelector('.reading-diagram').scrollHeight <= document.querySelector('.reading-diagram').clientHeight };
      }, ratio).then(found => found.jsonValue());
      assert.ok(layer.width * 1.5 > 4096, String(layer.width));
      assert.deepEqual([layer.sides, layer.even, layer.scrolls], [[12, 12, 12, 12], true, true], String(ratio));
    }
    assert.equal(await page.evaluate(() => window.harness.state().layouts), 1);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('the shadow of a box at the drawing\'s edge fades out whole', async () => {
    const { page, errors } = await open();
    // The diamond is the tallest box: its tips are as near the drawing's upper and lower edge as any box comes.
    await page.evaluate(text => window.harness.show(text), '```mermaid\nflowchart LR\n  A{要不要画图} --> B\n  B --> C{再看一眼}\n```');
    await moving(page);
    await page.waitForFunction(() => !document.querySelector('.reading-diagram.is-entering'));
    const alpha = await page.evaluate(() => {
      const [canvas] = window.harness.inside('.reading-diagram-stage'), { width, height } = canvas, paint = canvas.getContext('2d');
      const most = (...place) => Math.max(...paint.getImageData(...place).data.filter((_, index) => index % 4 === 3));
      return { rim: [most(0, 0, width, 1), most(0, height - 1, width, 1), most(0, 0, 1, height), most(width - 1, 0, 1, height)], past: most(0, height - 12, width, 1) };
    });
    // Where the drawing ends the shadow is still to be seen: cut there, it would end in a straight line.
    assert.deepEqual([alpha.rim, alpha.past > 4], [[0, 0, 0, 0], true], JSON.stringify(alpha));
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('a flowchart taken away half read is let go of at once', async () => {
    const { page, errors } = await open(countReads), device = await page.context().newCDPSession(page);
    await page.evaluate(text => window.harness.show(text), flow('一'));
    await moving(page);
    const read = await page.evaluate(text => new Promise(resolve => {
      const proto = SVGGeometryElement.prototype, read = proto.getPointAtLength, channel = new MessageChannel(); let points = 0;
      channel.port1.onmessage = () => { window.harness.show('图没有了'); proto.getPointAtLength = read; resolve(points); };
      proto.getPointAtLength = function (at) { if (++points === 300) { window.__half = new WeakRef(this.ownerSVGElement); channel.port2.postMessage(0); } return read.call(this, at); };
      window.harness.show(text);
    }), chain('h'));
    assert.ok(read >= 300 && read < 400, String(read));
    let held = true;
    for (let round = 0; held && round < 10; round++) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await device.send('HeapProfiler.collectGarbage');
      held = await page.evaluate(() => window.__half.deref() !== undefined);
    }
    assert.equal(held, false);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('frames that keep costing more than the budget leave every drawing still, the next ones too', async () => {
    const { page, errors } = await open();
    await page.evaluate(text => window.harness.show(text), flow('慢'));
    await moving(page);
    // Pointed at, it never comes to rest before its frames are counted.
    await page.mouse.move(100, 60);
    await page.evaluate(() => { window.__frameCost = 5; });
    await still(page);
    await page.evaluate(text => window.harness.show(text), flow('再'));
    await page.waitForFunction(() => window.harness.inside('.drawing > svg .node').length === 3);
    await still(page);
    assert.equal(await page.evaluate(() => window.harness.state().layouts), 1);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('a ```3d block shows its groups as layers on the same context, keeps its height and canvas as the reply grows, and is freed with it', async () => {
    const { page, errors } = await open();
    const block = '```3d\nflowchart TB\nsubgraph U[界面层]\n  A[网页] & B[手机]\nend\nsubgraph S[服务层]\n  C{鉴权} -->|通过| D[(订单库)]\nend\nA --> C\nB <--> C\n```';
    await page.evaluate(text => window.harness.show(text), `${block}\n\n${flow('平')}`);
    await page.waitForFunction(() => window.harness.state().layered === 1 && window.harness.state().held?.textures === 1);
    const look = () => page.evaluate(() => {
      const picture = document.querySelector('.reading-diagram'), canvas = picture.shadowRoot.querySelector('.reading-diagram-layers');
      window.__canvas ??= canvas;
      return { height: picture.getBoundingClientRect().height, same: window.__canvas === canvas, name: picture.getAttribute('aria-label'), contexts: window.__contexts.length };
    });
    const before = await look();
    assert.deepEqual([before.contexts, before.name], [1, '界面层: 网页, 手机. 服务层: 鉴权, 订单库. 鉴权 → 订单库 (通过). 网页 → 鉴权. 手机 ↔ 鉴权']);
    await page.evaluate(text => window.harness.show(text), `${block}\n\n${flow('平')}\n\n后文`);
    assert.deepEqual(await look(), before);
    // The wheel over it moves the page.
    await page.mouse.move(300, 100); await page.mouse.wheel(0, 200);
    await page.waitForFunction(() => window.scrollY > 0);
    await page.evaluate(() => { document.documentElement.dataset.motion = 'off'; });
    await page.waitForFunction(() => !document.querySelector('.is-layered') && window.harness.inside('.drawing > svg')[0].getBoundingClientRect().height > 0);
    await page.evaluate(() => { delete document.documentElement.dataset.motion; });
    await page.waitForFunction(() => window.harness.state().layered === 1);
    await page.evaluate(() => window.harness.show('图没有了'));
    await page.waitForFunction(() => window.harness.state().layered === 0 && window.harness.state().held.textures === 0);
    assert.deepEqual(errors, []);
    await page.close();
  });

  await t.test('without WebGL, or once its context is lost, the drawing stays still without an error', async () => {
    const bare = await open(() => { window.__noWebgl = true; });
    await bare.page.evaluate(text => window.harness.show(text), flow('六'));
    await bare.page.waitForFunction(() => window.harness.inside('svg').length);
    await still(bare.page);
    assert.deepEqual(await bare.page.evaluate(() => [window.harness.state().contexts, window.harness.inside('svg .node').length]), [0, 3]);
    assert.deepEqual(bare.errors, []);
    const { page, errors } = await open();
    await page.evaluate(text => window.harness.show(text), flow('七'));
    await moving(page);
    await page.evaluate(() => window.__contexts[0].getExtension('WEBGL_lose_context').loseContext());
    await still(page);
    await page.evaluate(text => window.harness.show(text), flow('八'));
    await still(page);
    assert.deepEqual(errors, []);
    await page.close(); await bare.page.close();
  });
});
