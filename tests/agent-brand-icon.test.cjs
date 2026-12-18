const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { AntigravityLogo } = require('../src/features/agents/AgentBrandIcon.ts');
const marks = require('../assets/brands/official-marks.json');
const colour = require('../src/assets/brands/antigravity-colour.json');

// Ten live blur filters cost the GPU 160-180 ms the first time an Antigravity icon showed (the 编码助手 settings page).
test('Antigravity draws its colour from the pre-rendered bitmap, with no live filter, inside its own outline', () => {
  const html = renderToStaticMarkup(React.createElement(React.Fragment, null, React.createElement(AntigravityLogo, { size: 14 }), React.createElement(AntigravityLogo)));
  const icons = html.split('</svg>').filter(Boolean);
  assert.equal(icons.length, 2);
  for (const icon of icons) {
    assert.doesNotMatch(icon, /<filter|feGaussianBlur|filter=/);
    assert.ok(icon.includes(`<path d="${marks.antigravity.path}" fill="${marks.antigravity.fill}"></path>`), 'the official outline and base colour');
    const [x, y, width, height] = marks.antigravity.mask;
    assert.ok(icon.includes(`href="${colour.href}" x="${x}" y="${y}" width="${width}" height="${height}"`), 'the bitmap covers the mask region');
    const [, mask] = icon.match(/<mask id="([\w-]+)" style="mask-type:alpha"/);
    assert.ok(icon.includes(`mask="url(#${mask})"`));
  }
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, 2, 'each icon has its own mask id');
  assert.deepEqual(colour.region, marks.antigravity.mask);
  assert.match(colour.href, /^data:image\/webp;base64,/);
});
