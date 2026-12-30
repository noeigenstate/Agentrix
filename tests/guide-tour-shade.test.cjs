// The tutorial dims everything but the step's target. At every display scale the dimming ends where the target's ring begins.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { timeoutScale } = require('../scripts/wait.mjs');
const { githubActions } = require('../scripts/clipboard-policy.cjs');

const noop = () => {}, pad = 6;
const element = () => ({ style: { setProperty: noop }, classList: { toggle: noop }, offsetHeight: 200, focus: noop });

// The tour over one target, with each overlay's style as the page ends up with it: what React rendered, then what the tour wrote.
// With more than one thing to point at, `target` is the place of each by its selector; `pressNext` goes on to the second step; `list` is the list the message box has open.
function tour(t, target, { pressNext = false, list } = {}) {
  const shades = { current: Array.from({ length: 4 }, element) }, single = [];
  let view;
  stubGlobals(t, {
    window: { innerWidth: 1500, innerHeight: 942, addEventListener: noop, removeEventListener: noop },
    document: { querySelector: () => null, querySelectorAll: selector => target[selector] ? [{ getClientRects: () => [1], getAttribute: () => 'list', focus: noop, contains: () => false, place: target[selector] }] : [],
      getElementById: () => list ?? null }, ResizeObserver: class { observe() {} disconnect() {} },
  }, () => view?.dispose());
  view = hookHarness('src/features/guide/GuideTour.tsx', {
    './i18n': { t: text => text }, './shortcuts': { shortcut: () => '' }, './platform': { isMac: false }, './cli-names': { cliNames: () => '' },
    './observeBounds': { observeBounds: (point, change) => { change(point()?.place ?? target); return noop; } },
  }, { useRef: initial => {
    if (Array.isArray(initial)) return shades;
    const ref = { current: initial === null ? element() : initial };
    if (initial === null) single.push(ref.current);
    return ref;
  } });
  const draw = () => elements(view.render('GuideTour', { projects: [], focusedId: null, withAdd: !pressNext, onClose: noop }).result);
  let drawn = draw(), from = 0;
  // Each render hands out new stand-in nodes; a step writes to those of the render that began it.
  if (pressNext) { from = single.length; drawn.find(node => node.type === 'button' && node.props.className.includes('primary')).props.onClick(); drawn = draw(); }
  const rendered = name => drawn.filter(node => String(node.props.className).split(' ').includes(name));
  const style = (nodes, written) => nodes.map((node, index) => ({ ...node.props.style, ...written[index].style }));
  return { shades: style(rendered('tour-shade'), shades.current), ring: style(rendered('tour-ring'), [single[from + 1]])[0], bubble: single[from].style };
}

// Where a box is drawn: laid out, its edges rounded to whole screen pixels, then moved and stretched by its transform.
function painted(style, scale) {
  const [left, top, width, height] = ['left', 'top', 'width', 'height'].map(key => parseFloat(style[key]));
  const snap = value => Math.round(value * scale) / scale;
  const [, dx = 0, dy = 0, sx = 1, sy = 1] = (/^translate3d\((.+?)px, (.+?)px, 0\)(?: scale\((.+?), (.+?)\))?$/.exec(style.transform ?? '') ?? []).map(value => value && Number.parseFloat(value));
  return [snap(left) + dx, snap(top) + dy, snap(left) + dx + (snap(left + width) - snap(left)) * sx, snap(top) + dy + (snap(top + height) - snap(top)) * sy];
}

test('下达指令 points at the message box: its bubble stands right above it, clear of the activity pane', t => {
  const place = (left, top, right, bottom) => ({ left, top, width: right - left, height: bottom - top });
  const { ring, bubble } = tour(t, { '.project-panel': place(290, 40, 1490, 930), '.project-panel .panel-terminal-area': place(290, 40, 1130, 930),
    '.project-panel .reading-composer': place(350, 840, 1070, 890) }, { pressNext: true });
  assert.deepEqual([ring.left, ring.top, ring.width, ring.height], ['344px', '834px', '732px', '62px']);
  const [, left, top] = /^translate3d\((.+?)px, (.+?)px, 0\)$/.exec(bubble.transform).map(Number);
  assert.ok(left >= 350 && left + 340 <= 1070, `within the box’s sides: ${left}`);
  assert.equal(top + 200 + 14, 834, 'its foot is 14 px over the ring');
});

test('an open list that has lost its positioned parent or its pane begins where it is drawn', t => {
  const place = (left, top, right, bottom) => ({ left, top, width: right - left, height: bottom - top }), at = top => ({ getBoundingClientRect: () => ({ top }), clientTop: 0 });
  const target = { '.project-panel .reading-composer': place(350, 840, 1070, 890), '.project-panel .reading-composer textarea': place(360, 850, 1060, 880) };
  for (const [offsetParent, pane, ringTop] of [[null, at(40), '694px'], [at(600), null, '694px'], [null, null, '694px'], [at(600), at(40), '614px']]) {
    const list = { offsetParent, offsetTop: 20, closest: () => pane, getBoundingClientRect: () => ({ top: 700 }) };
    assert.equal(tour(t, target, { pressNext: true, list }).ring.top, ringTop);
  }
});

for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
  test(`at ${scale * 100}% the four shades end on the ring's edges and cover the rest of the window`, t => {
    const target = { left: 12, top: 92, width: 732, height: 838 }, { shades, ring } = tour(t, target);
    const [left, top, right, bottom] = [target.left - pad, target.top - pad, target.left + target.width + pad, target.top + target.height + pad];
    const expected = [[0, 0, 1500, top], [0, top, left, bottom], [right, top, 1500, bottom], [0, bottom, 1500, 942]];
    assert.equal(shades.length, 4);
    for (const [box, edges] of [...shades.map((style, index) => [style, expected[index]]), [ring, [left, top, right, bottom]]]) {
      painted(box, scale).forEach((edge, side) => assert.ok(Math.abs(edge - edges[side]) <= .5 / scale + 1e-6, `edge ${side}: drawn at ${edge}, meant at ${edges[side]}`));
    }
  });
}

// ---- the lists the message box opens, in a real browser: the app's own tour, lists and style sheets around a stand-in pane ----
const browserPath = [
  process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe'),
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe'),
  '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(filename => filename && fs.existsSync(filename));
const browserTest = { skip: !githubActions(process.env) ? 'Browser tests run only in GitHub Actions.' : !browserPath, timeout: 120000 * timeoutScale };
const ENTRY = `
import { createElement as h, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { GuideTour } from '/src/features/guide/GuideTour.tsx';
import { commandList, composerAria } from '/src/features/reading/CommandList.tsx';
import { MentionPalette } from '/src/features/reading/MentionPalette.tsx';
import { applyLanguage } from '/src/shared/i18n.ts';
applyLanguage('zh');
const names = Array.from({ length: 12 }, (_, at) => 'item-' + at), chosen = name => { window.chosen = name; };
function Pane() {
  const [list, setList] = useState(''); window.openList = kind => flushSync(() => setList(kind));
  const palette = { open: list === '/', matches: names.map(name => ({ name, description: name, source: 'builtin' })), selection: 0, listId: 'commands', optionId: at => 'command-' + at,
    complete: command => chosen(command.name) };
  const mentions = { open: list === '@', items: names.map(path => ({ kind: 'file', file: { path, kind: 'file' } })), files: names, query: '', selection: 0, listId: 'mentions',
    optionId: at => 'mention-' + at, complete: item => chosen(item.file.path) };
  return h('section', { className: 'project-panel' }, h('header', { className: 'panel-header' }), h('div', { className: 'panel-terminal-area' },
    h('div', { className: 'terminal-split-body', 'data-reading': 'true', style: { height: '100%' } },
      h('div', { className: 'reading-view' + (mentions.open ? ' is-listing' : '') },
      h('div', { className: 'reading-scroll-area' }), commandList(palette),
      h('div', { className: 'reading-composer' }, h(MentionPalette, { mentions }), h('textarea', { rows: 1, ...composerAria(palette, mentions) }))))));
}
createRoot(document.getElementById('root')).render([h(Pane, { key: 'pane' }), h(GuideTour, { key: 'tour', projects: [], focusedId: null, withAdd: false, onClose() {} })]);`;

async function tourPage(t) {
  const { build } = await import('vite');
  const { output } = await build({ root: path.join(__dirname, '..'), configFile: false, logLevel: 'silent', publicDir: false,
    plugins: [{ name: 'tour-entry', resolveId: id => id === 'tour-entry' ? '\0tour-entry.js' : null, load: id => id === '\0tour-entry.js' ? ENTRY : null }],
    build: { write: false, minify: false, rollupOptions: { input: 'tour-entry', output: { format: 'iife', codeSplitting: false } } } });
  const browser = await require('playwright-core').chromium.launch({ executablePath: browserPath, headless: true, timeout: 30000 * timeoutScale });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<!doctype html><html lang="zh"><body><div class="app-shell" style="position:relative">' +
    '<div id="root" style="position:absolute;display:grid"></div></div></body></html>');
  for (const sheet of ['shared/styles/themes', 'shared/styles/styles', 'features/workspace/workspace', 'features/reading/reading-flow', 'features/reading/reading', 'features/reading/reading-motion',
    'features/settings/settings', 'shared/styles/workbench', 'shared/styles/typography']) await page.addStyleTag({ path: path.join(__dirname, '../src', `${sheet}.css`) });
  await page.addScriptTag({ content: output.find(item => item.type === 'chunk').code });
  await page.getByRole('button', { name: '下一步' }).click();
  await page.getByRole('heading', { name: '下达指令' }).waitFor();
  return page;
}

test('drawn: in 下达指令 the mouse picks from the / and @ lists, and nothing else of the window opens with them', browserTest, async t => {
  const page = await tourPage(t);
  // An expanded project, the smallest window, and a card lower than the @ list, whose pane clips the list's top.
  for (const [width, height, card] of [[1200, 800, null], [820, 560, null], [1200, 800, { left: 20, top: 360, width: 560, height: 260 }]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(([expanded, place]) => {
      document.querySelector('.app-shell').classList.toggle('focus-mode', expanded);
      for (const [side, value] of Object.entries(place)) document.getElementById('root').style[side] = `${value}px`;
    }, [!card, card ?? { left: 0, top: 40, width, height: height - 40 }]);
    for (const kind of ['/', '@', '']) {
      const drawn = await page.evaluate(async list => {
        window.openList(list);
        const frame = () => new Promise(requestAnimationFrame);
        await frame(); await frame(); await Promise.all(document.getAnimations().map(animation => animation.finished)); await frame();
        const box = name => document.querySelector(name).getBoundingClientRect(), pane = box('.terminal-split-body'), composer = box('.reading-composer'), ring = box('.tour-ring');
        const listed = list ? box('.reading-commands') : composer, top = Math.max(listed.top, pane.top + 6), middle = (composer.left + composer.right) / 2;
        const usable = (x, y) => !document.elementFromPoint(x, y).closest('.tour-layer');
        const rows = [...document.querySelectorAll('[role="option"]')].map(row => row.getBoundingClientRect()).filter(row => row.top >= top && row.bottom <= listed.bottom);
        return { ring: Math.round(ring.top - top), foot: Math.round(ring.bottom - composer.bottom), composer: usable(middle, composer.top + 20),
          outside: [[middle, top - 8], [middle, box('.panel-header').top + 20], [composer.left - 8, composer.top - 20], [composer.right + 8, composer.top - 20], [middle, composer.bottom + 8]]
            .filter(([x, y]) => usable(x, y)),
          rows: rows.map(row => [row.left + row.width / 2, row.top + row.height / 2]) };
      }, kind);
      const where = `${width}×${height}${card ? ' card' : ''} "${kind}"`;
      assert.deepEqual({ ...drawn, rows: drawn.rows.length > 1 }, { ring: -6, foot: 6, composer: true, outside: [], rows: !!kind }, where);
      for (const [x, y] of drawn.rows) {
        await page.evaluate(() => { window.chosen = null; }); await page.mouse.click(x, y);
        assert.match(await page.evaluate(() => window.chosen) ?? 'nothing', /^item-/, `${where}: a click at ${x}, ${y}`);
      }
    }
  }
});
