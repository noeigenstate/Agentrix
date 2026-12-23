// Words keep their sub-pixel edges only over a plain opaque box Chromium can vouch for. A round clip hides one, a box that draws a shadow with its colour is none, and a
// scroller with nothing to scroll leaves its colour on the layer below. Each surface here was measured grey in the window and brings a ground of its own.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const agents = readCss('src/features/agents/seats-dialog.css'), panel = readCss('src/features/native-session/native-panel.css');
const sheet = background => ({ content: "''", position: 'absolute', inset: '0', 'z-index': '-1', background });
const ownLayer = { position: 'relative', isolation: 'isolate' };

test('a conversation too short to scroll lies on the reading surface itself', () => {
  assert.equal(readCss('src/features/reading/reading.css').rule('.reading-content').background, 'var(--reading-surface)');
});

test('the result panel\'s head, body and foot each have the panel\'s colour and round the corners they reach', () => {
  const card = panel.rule('.native-panel').background;
  assertRule(panel, '.native-panel-head', { background: card, 'border-radius': '15px 15px 0 0' });
  assertRule(panel, '.native-panel-foot', { background: card, 'border-radius': '0 0 15px 15px' });
  assertRule(panel, '.native-panel-body', ownLayer);
  assertRule(panel, '.native-panel-body::before', sheet(card));
});

test('the team dialog clips nothing: a sheet lies inside its corners, and its bars and scrollers have grounds of their own', () => {
  const card = agents.rule('.seats-dialog').background;
  assertRule(agents, '.seats-dialog', { overflow: 'visible', isolation: 'isolate' });
  assertRule(agents, '.seats-dialog::before', { ...sheet(card), inset: '5px' });
  for (const bar of ['.seats-head', '.seats-toolbar']) assert.equal(agents.rule(bar).background, card, bar);
  const scrollers = ['.seats-strip', '.seats-chart', '.seats-groups', '.seats-library', '.seats-menu-list'];
  for (const selector of scrollers) assertRule(agents, selector, ownLayer);
  assertRule(agents, `:is(${scrollers.join(', ')})::before`, sheet('inherit'));
  // Its own layer would keep a lifted card under the toolbar.
  assert.ok(Number(agents.rule('.seats-chart:has(.seats-team-grid.is-reordering)')['z-index']) > Number(agents.rule('.seats-toolbar')['z-index']));
});

test('every part that reaches a corner of the team dialog rounds it, with the tray beside the chart or over it', () => {
  const bottom = { 'border-radius': '0 0 15px 15px' };
  assertRule(agents, '.seats-head', { 'border-radius': '15px 15px 0 0', overflow: 'clip' });
  for (const selector of ['.seats-chart', '.seats-library', '.seats-routing-review']) assertRule(agents, selector, bottom);
  assertRule(agents, '.seats-palette', { 'border-bottom-right-radius': '15px', overflow: 'clip' });
  const beside = '@media (width >= 1400px)';
  assert.deepEqual([agents.rule('.seats-palette', beside).position, agents.rule('.seats-chart', beside)['border-bottom-right-radius']], ['static', '0']);
  assertRule(agents, '.seats-role-scrim', { 'border-radius': '15px', overflow: 'clip' });
  assertRule(agents, '.seats-role-editor', { 'border-radius': '16px 15px 15px 16px' });
});

test('what opens over the team dialog has a ground inside its own corners', () => {
  for (const selector of ['.seats-menu', '.seats-nowbox']) {
    const { position, 'z-index': level } = agents.rule(selector);
    assert.ok(/^(fixed|absolute)$/.test(position) && Number(level) > 0, `${selector} keeps its sheet above its own colour`);
  }
  assertRule(agents, ':is(.seats-menu, .seats-nowbox)::before', { ...sheet('inherit'), inset: '4px' });
  assertRule(agents, '.seats-role-editor :is(header, footer)', { position: 'relative', background: agents.rule('.seats-role-editor').background });
  assertRule(agents, '.seats-role-editor header', { 'border-radius': '15px 15px 0 0' });
  assertRule(agents, '.seats-role-editor footer', { 'border-radius': '0 0 15px 15px' });
});

test('team memory rounds the corners it reaches and has a sheet inside its own clip', () => {
  const memory = readCss('src/features/team-memory/team-memory.css');
  assertRule(memory, '.tm-panel', { ...ownLayer, 'border-radius': '0 0 15px 15px' });
  assertRule(memory, '.tm-panel::before', sheet('inherit'));
});

test('a stuck member\'s last words are painted after the words around them', () => {
  assertRule(readCss('src/features/agents/team-directory.css'), '.stuck-said', { position: 'relative', background: 'var(--bg-hover)' });
});

test('the dropdown\'s shadow is a ring over its edge, so nothing but the menu\'s plain colour lies under its options', () => {
  const css = readCss('src/shared/Select.css'), menu = css.rule('.select-menu'), ring = css.rule('.select-menu::after');
  assert.equal(menu['box-shadow'], undefined, 'a shadow drawn with the colour makes it no ground');
  assert.equal(css.rule('.select-menu::before'), undefined);
  assert.deepEqual([ring.content, ring.position, ring['z-index'], ring['pointer-events'], ring.background], ["''", 'fixed', '1', 'none', undefined]);
  assert.equal(ring.inset, ['top', 'right', 'bottom', 'left'].map(side => `anchor(${menu['anchor-name']} ${side})`).join(' '));
  assert.equal(ring['border-radius'], menu['border-radius']);
  const light = readCss('src/shared/styles/themes.css'), theme = ':root[data-theme="light"] .select-menu';
  assert.ok(ring['box-shadow'] && light.rule(`${theme}::after`)['box-shadow']);
  assert.equal(light.rule(theme)?.['box-shadow'], undefined);
  // The sliding menu is the ring's container and clips it, so the shadow waits for the slide's end and then fades in instead of appearing at once.
  const slide = css.rule('.select-menu[data-side]').animation.split(' ')[1], shadow = css.rule('.select-menu[data-side]::after').animation.split(' ');
  assert.deepEqual([shadow[0], shadow[3], shadow[4]], ['select-shadow-in', slide, 'backwards']);
  assert.deepEqual(css.rule('from', '@keyframes select-shadow-in'), { opacity: '0' });
});
