const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { AntigravityLogo, CodexLogo, ClaudeLogo, brandIconOf } = require('../src/features/agents/AgentBrandIcon.ts');
const marks = require('../assets/brands/official-marks.json');
const codexViewBox = '180.499 180.499 354.675 354.675';

const root = path.join(__dirname, '..');
const asset = name => fs.readFileSync(path.join(root, 'assets/brands', name));
const geometry = svg => ({
  viewBox: svg.match(/viewBox="([^"]+)"/)[1],
  path: svg.match(/<path d="([^"]+)"/)[1],
});

function loadTimeline() {
  const filename = path.join(root, 'src/features/reading/Timeline.tsx');
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, filename);
  return mod.exports;
}

test('bundled vectors retain the authenticated source geometry and attribution', () => {
  const fixtures = [
    ['openai-blossom-black.svg', marks.openai, marks.openai.blackSha256],
    ['openai-blossom-white.svg', marks.openai, marks.openai.whiteSha256],
    ['claude-spark.svg', marks.claude, marks.claude.svgSha256],
  ];
  for (const [name, mark, expectedHash] of fixtures) {
    const svg = asset(name);
    assert.equal(crypto.createHash('sha256').update(svg).digest('hex'), expectedHash, name);
    const viewBox = mark === marks.openai ? '0 0 716 716' : mark.viewBox;
    assert.deepEqual(geometry(svg.toString()), { viewBox, path: mark.path }, name);
    assert.ok(mark.source.startsWith('https://'));
    assert.match(mark.attribution, /trademarks/);
    assert.doesNotMatch(svg.toString(), /<(?:image|script|foreignObject)|(?:href|src)=/);
  }
  assert.equal(marks.openai.source, 'https://cdn.openai.com/brand/openai-logos.zip');
  assert.equal(marks.claude.source, 'https://claude.com/');
});

test('marks preserve aspect ratio and original paths in balanced square viewBoxes', () => {
  for (const [Logo, mark, viewBox] of [[CodexLogo, marks.openai, codexViewBox], [ClaudeLogo, marks.claude, marks.claude.viewBox]]) {
    for (const size of [16, 22, 24, 26]) {
      const html = renderToStaticMarkup(React.createElement(Logo, { size }));
      assert.match(html, new RegExp(`width="${size}" height="${size}"`));
      assert.match(html, /preserveAspectRatio="xMidYMid meet"/);
      assert.match(html, /aria-hidden="true" focusable="false"/);
      assert.deepEqual(geometry(html), { viewBox, path: mark.path });
      assert.doesNotMatch(html, /<(?:line|g|image)|transform=|https?:\/\//);
      assert.equal((html.match(/<path /g) || []).length, 1);
    }
  }
  assert.equal(marks.openai.viewBox, codexViewBox);
  assert.match(marks.openai.sourceNotes, /original SVG viewBox is 0 0 716 716/);
  assert.equal(marks.claude.viewBox, '0 0 125 125');
});

test('Claude uses the official orange and Codex keeps its original white in mono', () => {
  assert.match(renderToStaticMarkup(React.createElement(ClaudeLogo)), /fill="#D97757"/);
  const codex = renderToStaticMarkup(React.createElement(CodexLogo));
  assert.match(codex, /color="#ffffff"/);
  assert.match(codex, /fill="currentColor"/);
});

test('Codex follows the selected theme while keeping its official geometry', t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'document', descriptor); else delete globalThis.document; });
  globalThis.document = { documentElement: { dataset: {} } };
  for (const [theme, ink] of [['light', '#24272d'], ['mono', '#ffffff']]) {
    document.documentElement.dataset.theme = theme;
    const html = renderToStaticMarkup(React.createElement(CodexLogo));
    assert.match(html, new RegExp(`color="${ink}"`));
    assert.match(html, /fill="currentColor"/);
    assert.deepEqual(geometry(html), { viewBox: codexViewBox, path: marks.openai.path });
  }
  delete document.documentElement;
  assert.match(renderToStaticMarkup(React.createElement(CodexLogo)), /color="#ffffff"/);
});

// The press-asset One Color / White icon path in its 0 0 180 180 box (the mark Agentrix drew before the colour icon).
const pressAssetPath = 'M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125'
  + 'C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062'
  + 'C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z';
const numbers = text => text.match(/-?\d+(?:\.\d+)?/g).map(Number);

test('Antigravity keeps the official colour favicon geometry and the press-asset outline', () => {
  const agy = marks.antigravity, svg = asset('antigravity-color.svg');
  assert.equal(crypto.createHash('sha256').update(svg).digest('hex'), agy.svgSha256);
  assert.equal(crypto.createHash('sha256').update(pressAssetPath).digest('hex'), 'cbc9e89e57b6ec9d4a155a53e84b722edc8f4ffcf9e33f6765bbd04cbca77422');
  const text = svg.toString();
  assert.ok(text.includes(`<path d="${agy.path}" fill="${agy.fill}"/>`));
  for (const { shape, region, blur, ...props } of agy.layers) {
    assert.ok(text.includes(`<${shape} ${Object.entries(props).map(([key, value]) => `${key}="${value}"`).join(' ')}/>`), props.fill);
    assert.ok(text.includes(`x="${region[0]}" y="${region[1]}" width="${region[2]}" height="${region[3]}"`));
    assert.ok(text.includes(`stdDeviation="${blur}"`));
  }
  assert.equal(agy.source, 'https://antigravity.google/favicon.svg');
  assert.match(agy.attribution, /trademarks/);
  // Same outline: the favicon path is the press-asset path scaled by 112/180, and the viewBox frames the same square.
  const [left, top, side] = numbers(agy.viewBox), scale = side / 180, from = numbers(pressAssetPath), to = numbers(agy.path);
  assert.equal(to.length, from.length);
  to.forEach((value, at) => assert.ok(Math.abs(value - (at % 2 ? top : left) - from[at] * scale) < 0.01, `point ${at}`));
});

test('Antigravity renders in colour with ids no other icon shares, in every theme', t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => { if (descriptor) Object.defineProperty(globalThis, 'document', descriptor); else delete globalThis.document; });
  globalThis.document = { documentElement: { dataset: {} } };
  assert.equal(brandIconOf('agy'), AntigravityLogo);
  for (const theme of ['light', 'mono']) {
    document.documentElement.dataset.theme = theme;
    const one = React.createElement(AntigravityLogo, { size: 22 });
    const html = renderToStaticMarkup(React.createElement(React.Fragment, null, one, React.createElement(AntigravityLogo), one));
    const icons = html.split('</svg>').filter(Boolean);
    assert.equal(icons.length, 3);
    for (const icon of icons) {
      assert.deepEqual(geometry(icon), { viewBox: marks.antigravity.viewBox, path: marks.antigravity.path });
      for (const colour of ['#3186FF', '#FC413D', '#FFE432', '#00B95C', '#FBBC04']) assert.ok(icon.includes(`fill="${colour}"`), colour);
      assert.doesNotMatch(icon, /fill="#(?:202124|ffffff|000000)"/i);
      assert.match(icon, /style="mask-type:alpha"/);
      assert.doesNotMatch(icon, /<(?:image|script|foreignObject)|(?:href|src)=/);
      // Every url(#…) points at an id defined inside the same icon.
      const ids = [...icon.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
      assert.equal(ids.length, 1 + marks.antigravity.layers.length);
      assert.deepEqual([...new Set([...icon.matchAll(/url\(#([^)]+)\)/g)].map(match => match[1]))].sort(), [...ids].sort());
      for (const id of ids) assert.match(id, /^[\w-]+$/);
    }
    const all = [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(all).size, all.length, 'ids repeat across icons');
  }
});

test('ClaudeSpark retains its export and size API as a direct official-logo alias', () => {
  const { ClaudeSpark } = loadTimeline();
  assert.equal(ClaudeSpark, ClaudeLogo);
  assert.equal(
    renderToStaticMarkup(React.createElement(ClaudeSpark, { size: 20 })),
    renderToStaticMarkup(React.createElement(ClaudeLogo, { size: 20 })),
  );
});

test('Claude keeps its official spark without a ring in failed, running and earlier turns', () => {
  const { TimelineStep, AgentMark } = loadTimeline();
  for (const state of [null, 'running', 'failed']) for (const latest of [false, true]) {
    const html = renderToStaticMarkup(React.createElement(TimelineStep, {
      at: 1, kind: 'agent', agent: 'claude', state, latest, who: 'Claude Code',
      mark: React.createElement(AgentMark, { agent: 'claude' }), children: null,
    }));
    assert.deepEqual(geometry(html), { viewBox: marks.claude.viewBox, path: marks.claude.path });
    assert.equal((html.match(/<path /g) || []).length, 1);
    assert.doesNotMatch(html, /<(?:circle|line|animate|image)\b/);
  }
  const css = readCss('src/features/reading/reading-flow.css');
  for (const { selector, property } of css.declarations) {
    if (!selector.includes('.reading-node') || !/^(?:box-shadow|outline|border(?:-(?:width|style|color))?)$/.test(property)) continue;
    for (const agent of ['claude', 'codex']) assert.match(selector, new RegExp(`:not\\([^)]*\\.is-${agent}\\b[^)]*\\)`), selector);
  }
});

test('Codex inherits its own ink, and a running node is a heavier ring with no animation', () => {
  const css = readCss('src/features/reading/reading-flow.css');
  assert.deepEqual(css.declarations.filter(({ selector, property }) => selector.includes('.agent-brand-codex') && property === 'fill'), []);
  assert.match(renderToStaticMarkup(React.createElement(CodexLogo)), /fill="currentColor"/);
  // Both official marks use the same box in the reading node: half the 32px avatar disc they stand on.
  assertRule(css, '.reading-node > :is(.agent-brand-codex, .agent-brand-claude)', { width: '16px', height: '16px' });
  assertRule(css, '.reading-step:is(.is-claude, .is-codex) .reading-node', { background: 'var(--bg-hover)' });
  assertRule(css, '.reading-node > .user-avatar', { width: '100%', height: '100%' });
  assert.deepEqual(css.blocks.filter(({ selector }) => /reading-spark|spark-bloom/.test(selector)), []);
  assert.deepEqual(css.declarations.filter(({ selector, property }) => selector.includes('agent-brand-') && ['animation', 'transform'].includes(property)), []);
  assert.deepEqual(css.atRules.filter(rule => rule.includes('spark-bloom') || rule.startsWith('@keyframes ')), []);
  const node = ':not(.is-user, .is-claude, .is-codex) .reading-node';
  assertRule(css, `.reading-step${node}`, { 'box-shadow': 'inset 0 0 0 1.5px var(--node-tint)' });
  assertRule(css, `.reading-step.is-running${node}`, { 'box-shadow': 'inset 0 0 0 2px var(--node-tint)' });
  assertRule(css, `.reading-step.is-failed${node}`, { '--node-tint': 'var(--flow-fail)', 'box-shadow': 'inset 0 0 0 2px var(--node-tint)' });
  assert.equal(css.rule('.reading-node')['box-shadow'], undefined, 'the base node has no ring');
  assert.deepEqual(css.declarations.filter(({ property }) => property === 'animation'), []);
});
