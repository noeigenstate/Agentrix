// The contrast of the overview and the conversation, worked out from the sheets on the ground each mark really stands on: 4.5:1 for words, 3:1 for marks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const workspace = readCss('src/features/workspace/workspace.css'), reading = readCss('src/features/reading/reading.css'), paint = readCss('src/features/reading/code-paint.css');
const themes = readCss('src/shared/styles/themes.css');
const dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;

// A colour as the sheets write it: a hex, a token, or a mix of two; a mix into transparent lies over `ground`.
function color(value, set, ground) {
  if (value === 'transparent') return ground;
  if (value.startsWith('#')) return [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16));
  const mix = /^color-mix\(in srgb, (.+?) (\d+%|var\(--tag-mix\)), (.+)\)$/.exec(value);
  if (!mix) return color(set[/^var\((--[\w-]+)/.exec(value)[1]], set, ground);
  const share = parseFloat(mix[2].startsWith('var') ? set['--tag-mix'] : mix[2]) / 100, rest = color(mix[3], set, ground);
  return color(mix[1], set, ground).map((part, at) => part * share + rest[at] * (1 - share));
}
const light = parts => parts.map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
  .reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
const contrast = (ink, ground) => { const [high, low] = [light(ink), light(ground)].sort((a, b) => b - a); return (high + .05) / (low + .05); };
function reads(ink, ground, least, what) { const found = contrast(ink, ground); assert.ok(found >= least, `${what}: ${found.toFixed(2)}`); }

test('the edge that alone tells a card’s or a split’s state, or an empty place, is 3:1 on the canvas and on the surfaces it bounds', () => {
  const edge = workspace.rule('.agentrix')['--edge-clear'];
  const uses = workspace.declarations.filter(({ value }) => value.includes('var(--edge-clear)')).map(({ selector }) => selector);
  for (const part of ['.has-unread', '.project-panel.drag-source', '.terminal-split.drag-source', '[data-tools-near]', '.project-slot.drag-placeholder', '.terminal-slot.drag-placeholder'])
    assert.ok(uses.some(selector => selector.includes(part)), part);
  for (const ground of ['--bg-app', '--bg-sidebar', '--bg-card']) reads(color(edge, dark), color(dark[ground], dark), 3, `on ${ground}`);
});

test('code, a diff and a quote in the owner’s own message read as they do in a reply', () => {
  const surface = reading.rule('.reading-user')['--reading-surface'], bar = reading.rule('.reading-markdown blockquote:not(.reading-alert)::before').background;
  const ink = selector => paint.rule(selector).color;
  const set = { ...dark, '--reading-surface': surface, ...paint.rule('.reading-code'), ...paint.rule('.reading-user .reading-code') };
  const ground = color(reading.rule('.reading-code').background, set), row = kind => color(set[`--code-${kind}`], set, ground);
  for (const [where, under] of [['the head', ground], ['an added row', row('added')], ['a removed row', row('removed')]])
    reads(color(reading.rule('.reading-code-bar').color, set), under, 4.5, `the quiet words on ${where}`);
  for (const word of ['keyword', 'string', 'number', 'comment']) reads(color(ink(`.reading-code code::highlight(code-${word})`), set), ground, 4.5, word);
  for (const count of ['--success-text', '--danger-text']) reads(color(set[count], set), ground, 4.5, `${count} in the head`);
  reads(color(ink('.reading-code pre > code::highlight(code-more)'), set), row('added'), 4.5, 'the added sign');
  reads(color(ink('.reading-user pre > code::highlight(code-fewer)'), set), row('removed'), 4.5, 'the removed sign');
  for (const under of ['--bg-hover', '--bg-card', '--bg-app', '--soft', '--bg-input']) reads(color(bar, set), color(set[under], set), 3, `the quote's bar on ${under}`);
});

test('a hovered and a pressed header keep every word at 4.5:1, and each tag stands a step over the header it lies on', () => {
  const header = '.app-shell:not(.focus-mode) .panel-header', hover = workspace.rule(`${header}:hover`), rest = workspace.rule('.panel-header');
  const pressed = workspace.rule('.app-shell:not(.focus-mode) .project-panel:not(.drag-source) > .panel-header:active:not(:has(button:not(.panel-name):active))');
  for (const [at, own] of [['rest', rest], ['hover', hover]]) {
    const set = { ...dark, '--tag-ground': own['--tag-ground'] }, ground = color(own['--tag-ground'], set);
    for (const state of ['working', 'review', 'error', 'decide']) {
      const tag = workspace.rule(`.status-badge.is-${state}`), fill = color(tag.background, set, ground);
      reads(color(tag.color, set), fill, 4.5, `${state} at ${at}`);
      assert.ok(light(fill) > light(ground), `${state} at ${at} is lighter than the header`);
      if (['review', 'decide'].includes(state)) reads(color(tag.color, set), color(tag.background, { ...set, ...workspace.rule('.status-button:hover') }, ground), 4.5, `${state} under the pointer`);
    }
  }
  assert.equal(hover.background, 'var(--tag-ground)');
  for (const own of [hover, pressed]) for (const quiet of ['.panel-index', '.panel-meta', '.status-badge'])
    reads(color(workspace.rule(quiet).color, dark), color(own.background, { ...dark, '--tag-ground': hover['--tag-ground'] }), 4.5, quiet);
});

test('a card’s fades have a size for each of their layers, the lower ones as the conversation sets them, so the last is whole at the edge', () => {
  const layers = value => value.split(/,\s*(?![^(]*\))(?=linear-gradient|100%)/), base = layers(reading.rule('.reading-scroll-area::before').background);
  const card = workspace.rule('.app-shell:not(.focus-mode) .reading-scroll-area::before'), images = layers(card['background-image']), sizes = layers(card['background-size']);
  assert.deepEqual([images.length, sizes.length], [base.length, base.length]);
  for (const at of [1, 2]) assert.ok(base[at].startsWith(images[at]) && base[at].includes(`/ ${sizes[at]} no-repeat`), `${images[at]} ${sizes[at]}`);
});
