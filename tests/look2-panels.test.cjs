// The look of the side panel, the settings and the dialogs: thin usage bars, figures that keep their width, tags that read in both themes, controls that answer alike,
// explanations of a readable width, one set of corners, and nothing that blurs what lies under it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const pane = readCss('src/features/agents/activity-pane.css');
const member = readCss('src/features/agents/member-window.css');
const seats = readCss('src/features/agents/seats-dialog.css');
const settings = readCss('src/features/settings/settings.css');
const runtime = readCss('src/features/settings/agent-runtime-settings.css');
const dashboard = readCss('src/features/dashboard/dashboard.css');
const lab = readCss('src/features/lab/lab.css');
const memory = readCss('src/features/team-memory/team-memory.css');
const voice = readCss('src/features/voice/voice-overlay.css');
const calls = readCss('src/features/agents/agent-calls.css');
const directory = readCss('src/features/agents/team-directory.css');
const sheets = { pane, member, seats, settings, runtime, dashboard, lab, memory, calls, directory };
const themes = readCss('src/shared/styles/themes.css');

// ---- colours: a token's value in a theme, and the contrast of two colours ----
const value = (set, name) => { const found = set[name]; return found.startsWith('var(') ? value(set, found.slice(4, -1)) : found; };
const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
const light = parts => parts.map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
  .reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
const contrast = (ink, ground) => { const [high, low] = [light(ink), light(ground)].sort((a, b) => b - a); return (high + .05) / (low + .05); };
const dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;
const sets = { dark, light: { ...dark, ...themes.rule(':root[data-theme="light"]') } };
const token = text => /^var\((--[\w-]+)\)$/.exec(text)[1];

test('a usage bar is 3px high, and every figure keeps even-width digits', () => {
  assertRule(pane, '.activity-meter', { height: '3px', overflow: 'hidden' });
  const even = { 'font-variant-numeric': 'tabular-nums' };
  for (const name of ['.activity-metric > b', '.activity-metric > small', '.activity-metric-label b', '.api-row dd', '.activity-routing-setting']) assertRule(pane, name, even);
  assertRule(member, '.member-window-counts', even);
  assertRule(lab, '.bar-row b', even);
});

test('a tag’s words read at 4.5:1 or more on its own fill in both themes', () => {
  assert.equal(dark['--tag-mix'], '14%');
  const tinted = ['.is-running', '.is-waiting', '.is-done', '.is-failed'].map(state => `.member-window-tag${state}`);
  assertRule(member, '.member-window-tag:is(.is-running, .is-waiting, .is-done, .is-failed)', { background: 'color-mix(in srgb, currentColor var(--tag-mix), transparent)' });
  assertRule(member, '.member-window-counts .is-bad', { background: 'color-mix(in srgb, var(--danger) var(--tag-mix), transparent)' });
  const tag = seats.rule('.seats-tag');
  for (const [theme, set] of Object.entries(sets)) {
    const card = rgb(value(set, '--bg-card')), on = tone => rgb(tone).map((part, at) => part * .14 + card[at] * .86);
    const reads = (ink, ground, name) => assert.ok(contrast(rgb(ink), ground) >= 4.5, `${theme} ${name}: ${contrast(rgb(ink), ground).toFixed(2)}`);
    for (const name of tinted) { const ink = value(set, token(member.rule(name).color)); reads(ink, on(ink), name); }
    reads(value(set, token(member.rule('.member-window-counts .is-bad').color)), on(value(set, '--danger')), 'a failed count');
    reads(value(set, token(tag.color)), rgb(value(set, token(tag.background))), '.seats-tag');
  }
});

test('the settings controls answer alike: an edge under the pointer, one focus light, and words that still read when switched off', () => {
  const box = '.setting-row :is(input:not([type="checkbox"], [type="range"]), textarea)', toggle = '.setting-row input[type="checkbox"]';
  assertRule(settings, `${box}:hover:not(:disabled, :focus-visible)`, { 'border-color': 'var(--border-hover)' });
  assertRule(settings, `${box}:focus-visible`, { outline: '2px solid transparent', 'box-shadow': 'var(--focus-soft)' });
  assertRule(settings, `${box}:disabled`, { color: 'var(--text-3)', cursor: 'not-allowed' });
  assertRule(settings, `${toggle}:hover:not(:disabled, :checked)`, { 'border-color': 'var(--text-1)' });
  assertRule(settings, `${toggle}:disabled`, { opacity: '.45', cursor: 'not-allowed' });
  assertRule(settings, '.shortcut-key:hover', { 'border-color': 'var(--border-hover)' });
  assertRule(settings, '.theme-option:has(input:focus-visible)', { outline: '2px solid var(--focus-ring)' });
  // A key's or a font's box has the dropdowns' ground and corner.
  for (const [css, name] of [[settings, '.setting-row.terminal-font-row input'], [runtime, '.runtime-key input'], [settings, '.shortcut-key']])
    assertRule(css, name, { height: '32px', 'border-radius': 'var(--radius-control)', background: 'var(--bg-control)' });
  for (const [theme, set] of Object.entries(sets)) assert.ok(contrast(rgb(value(set, '--text-3')), rgb(value(set, '--bg-control'))) >= 4.5, theme);
});

test('a focus drawn as a shadow keeps an outline for forced colours, the hotwords box too', () => {
  for (const css of [settings, voice, dashboard]) for (const { selector, properties } of css.blocks)
    if (/:focus/.test(selector) && properties['box-shadow']) assert.match(properties.outline ?? '', /^2px solid /, selector);
  // The hotwords box is a textarea of a .setting-row, so the settings' rule rings it; its own sheet must not take the outline away.
  assert.deepEqual(voice.declarations.filter(({ selector, property }) => selector.includes('.voice-hotwords') && property.startsWith('outline')), []);
});

test('a shortcut’s label keeps 140px or more beside its key, in a narrow window too', () => {
  const list = settings.rule('.shortcut-list'), key = parseInt(settings.rule('.shortcut-key')['min-width'], 10), gap = parseInt(settings.rule('.shortcut-row').gap, 10);
  const column = Number(/^repeat\(auto-fit, minmax\(min\(100%, (\d+)px\), 1fr\)\)$/.exec(list['grid-template-columns'])?.[1]);
  const between = parseInt(list.gap.split(' ')[1], 10);
  // The page's width in a window: less the dialog's margins, the sidebar and the page's own padding.
  for (const [view, sidebar, padding] of [[480, 0, 24], [640, 0, 24], [641, 216, 24], [900, 216, 24], [901, 260, 40], [1160, 260, 40]]) {
    const page = Math.min(800, Math.min(1120, view - 40) - sidebar - 2 * padding), columns = Math.max(1, Math.floor((page + between) / (column + between)));
    const label = (page - (columns - 1) * between) / columns - gap - key;
    assert.ok(label >= 140, `${view}px: ${label}`);
  }
});

test('a small sample’s bar is weaker yet stands out 3:1 from the card, and its model mark is not faded', () => {
  const inks = ['.passed', '.failed', '.untested', '.unfinished']
    .map(name => /var\(--(success|danger|text-3)\)/.exec(Object.values(dashboard.rule(`:is(.swatch, .seg)${name}`)).join())[0]);
  for (const name of ['.rel-row.is-small .rel-bar', '.kind-cell.is-small .kind-bar']) {
    const share = Number(dashboard.rule(name)?.opacity);
    assert.ok(share < 1, name);
    for (const [theme, set] of Object.entries(sets)) for (const ink of inks) {
      const card = rgb(value(set, '--bg-card')), drawn = rgb(value(set, token(ink))).map((part, at) => part * share + card[at] * (1 - share));
      assert.ok(contrast(drawn, card) >= 3, `${theme} ${name} ${ink}: ${contrast(drawn, card).toFixed(2)}`);
    }
  }
  assert.deepEqual(dashboard.declarations.filter(({ selector, property }) => property === 'opacity' && selector.includes('.mk')), []);
});

test('an explanation keeps to a line that reads: 480px beside a control, 640px on its own', () => {
  assertRule(settings, '.setting-row small', { 'max-width': '480px' });
  for (const name of ['.settings-note > :is(p, span)', '.settings-section .agents-intro']) assertRule(settings, name, { 'max-width': '640px' });
  assert.equal(settings.rule('.about-page .release-notes')['max-width'], '640px');
});

test('a card has the panel’s corner and a control its own, in every panel and both windows', () => {
  const cards = [[seats, '.seats-team-card'], [seats, '.seats-library-card'], [memory, '.tm-card'], [settings, '.about-product'], [settings, '.about-facts'], [settings, '.about-links'],
    [runtime, '.runtime-test'], [member, '.member-window-report'], [dashboard, '.panel'], [lab, '.panel'], [lab, '.exp-card'], [lab, '.choice'], [lab, '.empty-state']];
  for (const [css, name] of cards) assert.equal(css.rule(name)['border-radius'], 'var(--radius-panel)', name);
  for (const [css, name] of [[memory, '.tm-proof'], [lab, '.input'], [lab, '.stepper'], [lab, 'details.data summary'], [settings, '.theme-option']])
    assert.equal(css.rule(name)['border-radius'], 'var(--radius-control)', name);
});

test('nothing here blurs what lies under it or masks what scrolls: both are drawn again on every frame', () => {
  for (const [name, css] of Object.entries(sheets))
    assert.deepEqual(css.declarations.filter(({ property }) => /^(-webkit-)?(backdrop-filter|mask)/.test(property)), [], name);
});
