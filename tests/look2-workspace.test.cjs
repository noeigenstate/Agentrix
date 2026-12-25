// The look of the overview's cards, the workbench's seams and what floats: the mark in a card not started, the header's three steps, the fade under it, the edge that tells hover,
// unread and drag apart, one recipe for menus and hints, and nothing that costs frames.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const first = require('../src/shared/first-message.ts');

const workspace = readCss('src/features/workspace/workspace.css'), themes = readCss('src/shared/styles/themes.css'), styles = readCss('src/shared/styles/styles.css');
const select = readCss('src/shared/Select.css'), bench = readCss('src/shared/styles/workbench.css'), start = readCss('src/features/terminal/lead-start.css');
const CARD = '.app-shell:not(.focus-mode) .project-panel';

// The project's card before its conversation, with the orchestrator seat on `model`.
async function card(t, props = {}, model = 'opus') {
  const found = { installed: true }, seats = { lead: 'orchestrator', leadAgent: 'claude', effective: { orchestrator: { model } } };
  stubGlobals(t, { window: { agentrix: { routingSeats: async () => seats, onRouting: () => () => {} } } });
  let known; const read = new Promise(resolve => { known = resolve; });
  const view = hookHarness('src/features/terminal/LeadStart.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: text => text }, './cli-names': { cliNames: () => '' },
    './native-bridge.ts': { nativeBridge: () => null }, './native-store.ts': { refreshNativeSession: async () => false },
    './RoomHistory': { RoomHistory: () => null }, './UserAvatar': { UserAvatar: () => null }, './useFittingHint': { HIDDEN_NOTE: {}, useFittingHint: () => '', fullHintProps: () => ({}) },
    './feed-parts': { TimelineStep: ({ children }) => children, UserMessage: ({ text }) => text },
    './AgentBrandIcon.ts': { brandIconOf: agent => () => React.createElement('svg', { 'data-brand': agent }) },
  }, undefined, () => known());
  t.after(() => view.dispose());
  const all = { terminalId: 'look2', projectId: 'p', agents: { claude: found, codex: found, agy: found }, armed: false, split: true, onAction: async () => undefined, onNewTerminal() {}, ...props };
  const draw = () => renderToStaticMarkup(view.render('LeadStart', all).result);
  draw(); await read;
  return draw;
}
const mark = html => /<div class="lead-start-mark" aria-hidden="true">(.*?)<\/div>/.exec(html)?.[1];

test('a card not started shows the mark of its orchestrator’s CLI, without words, or the project’s own picture', async t => {
  assert.equal(mark((await card(t))()), '<svg data-brand="claude"></svg>');
  assert.equal(mark((await card(t, {}, 'gpt-6.1-sol'))()), '<svg data-brand="codex"></svg>');
  assert.match(mark((await card(t, { image: 'data:image/png;base64,AA==' }))()), /^<img class="project-image" src="data:image\/png;base64,AA==" alt="" [^>]*>$/);
});

test('the mark leaves with the first message, and shows neither beside a notice nor in an expanded project', async t => {
  const draw = await card(t);
  t.after(() => first.returnFirstMessage('look2'));
  first.keepDraft('look2', 'hi'); assert.ok(mark(draw()));
  assert.ok(first.sendDraft('look2', 'look2', true)); assert.equal(mark(draw()), undefined);
  assert.equal(mark((await card(t, { terminalId: 'other', agents: { claude: { installed: false } } }))()), undefined, 'a notice');
  assert.equal(mark((await card(t, { terminalId: 'open', split: false }))()), undefined, 'expanded');
  assertRule(start, '.lead-start-mark', { position: 'absolute', 'pointer-events': 'none' });
  assertRule(start, '.reading-scroll:has(> .room-history.has-history) + .lead-start-mark', { display: 'none' });
});

const value = (set, name) => { const found = set[name]; return found.startsWith('var(') ? value(set, found.slice(4, -1)) : found; };
const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
const light = parts => parts.map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4).reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
const contrast = (ink, ground) => { const [high, low] = [light(ink), light(ground)].sort((a, b) => b - a); return (high + .05) / (low + .05); };
const dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;
const sets = { dark, light: { ...dark, ...themes.rule(':root[data-theme="light"]') } };

test('the header reads name, then state, then number and branch, and all of it at 4.5:1 or more in both themes', () => {
  assertRule(workspace, '.panel-name', { color: 'var(--text-1)', 'font-weight': '600' });
  for (const quiet of ['.panel-index', '.panel-name small']) assert.deepEqual([workspace.rule(quiet).color, workspace.rule(quiet).background], ['var(--text-3)', undefined], quiet);
  assert.equal(workspace.rule('.status-badge.is-complete'), undefined, 'a seen round is grey words with a green dot');
  assertRule(workspace, '.status-badge.is-complete .status-dot', { color: 'var(--success)' });
  for (const [name, set] of Object.entries(sets)) {
    for (const [tone, ink] of [['--running', '--running'], ['--success', '--success-text'], ['--danger', '--danger-text']]) {
      const state = { '--running': 'working', '--success': 'review', '--danger': 'error' }[tone];
      assertRule(workspace, `.status-badge.is-${state}`, { color: `var(${ink})`, background: `color-mix(in srgb, var(${tone}) var(--tag-mix), var(--bg-card))` });
      const base = rgb(value(set, '--bg-card')), tint = rgb(value(set, tone)).map((part, at) => part * .14 + base[at] * .86);
      assert.ok(contrast(rgb(value(set, ink)), tint) >= 4.5, `${name} ${state}`);
    }
    for (const [ink, ground] of [['--text-3', '--bg-card'], ['--text-3', '--bg-hover'], ['--text-2', '--bg-selected'], ['--text-3', '--bg-menu']])
      assert.ok(contrast(rgb(value(set, ink)), rgb(value(set, ground))) >= 4.5, `${name}: ${ink} on ${ground}`);
  }
});

test('words leave under a card’s header through a fade of the surface that is whole at the edge, not a mask', () => {
  const fade = workspace.rule('.app-shell:not(.focus-mode) .reading-scroll-area::before');
  assert.ok(fade['background-image'].startsWith('linear-gradient(var(--reading-surface) var(--space-1), transparent)'));
  for (const [name, css] of Object.entries({ workspace, themes, styles, select, bench, start }))
    assert.deepEqual(css.declarations.filter(({ property }) => /^(-webkit-)?mask|^(-webkit-)?backdrop-filter$|^filter$/.test(property)), [], name);
});

test('a card’s edge steps up from rest to hover to unread, and a lifted card or split casts a window’s shadow', () => {
  const edges = [`${CARD}::after`, `${CARD}:hover::after`, `${CARD}.has-unread:not([data-focus-flight])::after`].map(name => workspace.rule(name)['box-shadow']);
  assert.deepEqual(edges, ['var(--raised)', 'inset 0 0 0 1px rgb(from var(--border-hover) r g b / .55), var(--raised)', 'inset 0 0 0 1px var(--edge-clear), var(--raised)']);
  assertRule(workspace, '.agentrix.is-reordering .project-panel.drag-source::after', { 'box-shadow': 'inset 0 0 0 1px var(--edge-clear), var(--shadow-dialog)' });
  assertRule(workspace, '.terminal-grid.is-reordering .terminal-split.drag-source', { outline: '1px solid var(--edge-clear)', 'box-shadow': 'var(--shadow-dialog)' });
  for (const slot of ['.project-slot', '.terminal-slot']) assertRule(workspace, `${slot}.drag-placeholder::before`, { background: 'var(--bg-sidebar)' });
});

test('the workbench’s side panes darken to the canvas before the seam, and a split’s lines light up at its grip', () => {
  assertRule(bench, '.focus-mode .workspace-layout > .focus-sidebar::after', {
    width: 'var(--space-2)', 'pointer-events': 'none', background: 'linear-gradient(to left, var(--bg-titlebar), transparent)' });
  assert.match(workspace.rule('.activity-pane').background, /^linear-gradient\(to right, var\(--bg-titlebar\), transparent\) left \/ var\(--space-2\) 100% no-repeat var\(--bg-aside\)$/);
  assertRule(workspace, '.has-splits .terminal-split[data-tools-near]', { 'box-shadow': '0 0 0 1px var(--edge-clear)' });
});

test('menus, dropdowns and hints share one ground, edge, corner, room and type', () => {
  const recipe = { border: '1px solid var(--hairline)', 'border-radius': 'var(--radius-panel)', background: 'var(--bg-menu)' };
  const floats = [[styles, '.dropdown'], [select, '.select-menu'], [styles, '.notice-toast'], [workspace, '.project-panel > .panel-nav-hud'], [workspace, '.reorder-hint']];
  for (const [css, name] of floats) assertRule(css, name, recipe);
  for (const [css, name] of [[styles, '.dropdown'], [select, '.select-menu']]) assertRule(css, name, { padding: 'var(--space-2)' });
  for (const name of ['.dropdown .menu-shortcut', '.terminal-context-menu button > span', '.explorer-context-menu button > span']) assertRule(styles, name, { 'font-size': 'var(--fs-meta)' });
  assertRule(workspace, ':is(.project-panel > .panel-nav-hud, .reorder-hint)::after', { 'box-shadow': 'var(--shadow-pop)' });
  assertRule(styles, '.dropdown button:hover:not(:disabled) > span:last-child:not(:first-child)', { color: 'var(--text-2)' });
});

test('motion moves only opacity, transform and scale, and an unread card redraws in steps, not on every frame', () => {
  for (const [name, css] of Object.entries({ workspace, start })) for (const { context, properties } of css.blocks.filter(({ context }) => context.some(at => at.startsWith('@keyframes'))))
    assert.deepEqual(Object.keys(properties).filter(key => !['opacity', 'transform', 'scale'].includes(key)), [], `${name} ${context}`);
  assert.match(workspace.rule(`${CARD}.has-unread:not([data-focus-flight], .drag-source) .panel-signal`).animation, /^signal-breathe 2\.5s steps\(/);
  assertRule(start, '.lead-start-mark', { animation: 'lead-start-mark-in var(--motion-enter) var(--ease-out) var(--motion-enter) backwards' });
});
