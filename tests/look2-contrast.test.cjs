// The contrast of the overview and the conversation, worked out from the sheets on the ground each mark really stands on, in both themes: 4.5:1 for words, 3:1 for marks.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');

const workspace = readCss('src/features/workspace/workspace.css'), reading = readCss('src/features/reading/reading.css'), paint = readCss('src/features/reading/code-paint.css');
const themes = readCss('src/shared/styles/themes.css');
const dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;
const sets = { dark, light: { ...dark, ...themes.rule(':root[data-theme="light"]') } };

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
  for (const [name, set] of Object.entries(sets)) for (const ground of ['--bg-app', '--bg-sidebar', '--bg-card'])
    reads(color(edge, set), color(set[ground], set), 3, `${name} on ${ground}`);
});

test('code, a diff and a quote in the owner’s own message read as they do in a reply', () => {
  const surface = reading.rule('.reading-user')['--reading-surface'], bar = reading.rule('.reading-markdown blockquote:not(.reading-alert)::before').background;
  const ink = selector => paint.rule(selector).color;
  for (const [name, theme] of Object.entries(sets)) {
    const set = { ...theme, '--reading-surface': surface, ...paint.rule('.reading-code'), ...paint.rule('.reading-user .reading-code') };
    const ground = color(reading.rule('.reading-code').background, set), row = kind => color(set[`--code-${kind}`], set, ground);
    for (const [where, under] of [['the head', ground], ['an added row', row('added')], ['a removed row', row('removed')]])
      reads(color(reading.rule('.reading-code-bar').color, set), under, 4.5, `${name}: the quiet words on ${where}`);
    for (const word of ['keyword', 'string', 'number', 'comment']) reads(color(ink(`.reading-code code::highlight(code-${word})`), set), ground, 4.5, `${name} ${word}`);
    for (const count of ['--success-text', '--danger-text']) reads(color(set[count], set), ground, 4.5, `${name}: ${count} in the head`);
    reads(color(ink('.reading-code pre > code::highlight(code-more)'), set), row('added'), 4.5, `${name}: the added sign`);
    reads(color(ink('.reading-user pre > code::highlight(code-fewer)'), set), row('removed'), 4.5, `${name}: the removed sign`);
    for (const under of ['--bg-hover', '--bg-card', '--bg-app', '--soft', '--bg-input']) reads(color(bar, set), color(set[under], set), 3, `${name}: the quote's bar on ${under}`);
  }
});

test('a pressed header keeps its number and its quiet words at 4.5:1, and a tag that waits on the owner reads the same on it', () => {
  const pressed = workspace.rule('.app-shell:not(.focus-mode) .panel-header:active:not(:has(button:not(.panel-name):active))'), decide = workspace.rule('.status-badge.is-decide');
  for (const [name, theme] of Object.entries(sets)) {
    const set = { ...theme, '--text-3': theme[/--[\w-]+/.exec(pressed['--text-3'])[0]] }, ground = color(pressed.background, set);
    for (const quiet of ['.panel-index', '.panel-meta', '.status-badge']) reads(color(workspace.rule(quiet).color, set), ground, 4.5, `${name} ${quiet}`);
    reads(color(decide.color, set), color(decide.background, set, ground), 4.5, `${name}: a decision's tag`);
  }
});

test('a card’s fades have a size for each of their layers, the lower ones as the conversation sets them, so the last is whole at the edge', () => {
  const layers = value => value.split(/,\s*(?![^(]*\))(?=linear-gradient|100%)/), base = layers(reading.rule('.reading-scroll-area::before').background);
  const card = workspace.rule('.app-shell:not(.focus-mode) .reading-scroll-area::before'), images = layers(card['background-image']), sizes = layers(card['background-size']);
  assert.deepEqual([images.length, sizes.length], [base.length, base.length]);
  for (const at of [1, 2]) assert.ok(base[at].startsWith(images[at]) && base[at].includes(`/ ${sizes[at]} no-repeat`), `${images[at]} ${sizes[at]}`);
});
