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
    './voice-input': { dictateInto: () => () => {} }, './VoiceButton': { VoiceButton: () => null },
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
  assertRule(start, '.reading-scroll.has-history + .lead-start-mark', { display: 'none' });
});

test('the room’s history marks the scroller it stands in while it has something to show, and takes the mark away with it', t => {
  const marks = new Set(), classList = { toggle: (name, on) => { if (on) marks.add(name); else marks.delete(name); }, remove: name => marks.delete(name) };
  const { jsx, jsxs } = require('react/jsx-runtime'), at = make => (...args) => {
    const tree = make(...args);
    if (/^room-history/.test(tree.props.className)) tree.props.ref.current = { parentElement: { classList } };
    return tree;
  };
  let groups = [];
  const view = hookHarness('src/features/room/RoomHistory.tsx', { 'react/jsx-runtime': { jsx: at(jsx), jsxs: at(jsxs) }, '@phosphor-icons/react': { Question: () => null }, './room.css': {},
    './useRoomHistory': { useRoomHistory: () => ({ groups, more() {}, loading: false, done: true, pages: 1 }), ROOM_PAGE: 20 }, './i18n': { t: text => text },
    './ConversationFeed': { ConversationDecorations: React.createContext(null) }, './feed-parts': {}, './room-entries': { withLive: found => found, historyIds: () => [] },
    './room-shown': { showInHistory() {} }, './RoomLive': {}, './useRoomLive': { usePaneEntries: () => new Map() }, './useSeatNames.ts': {}, './role-steps.ts': {} });
  t.after(() => view.dispose());
  const draw = () => { view.render('RoomHistory', { projectId: 'p', terminalId: 't', session: null, scroller: { current: null }, onError() {} }); return [...marks]; };
  assert.deepEqual(draw(), []);
  groups = [{ segment: { id: 's' }, entries: [{ id: 'e' }] }];
  assert.deepEqual(draw(), ['has-history']);
  groups = [];
  assert.deepEqual(draw(), []);
});

const value = (set, name) => { const found = set[name]; return found.startsWith('var(') ? value(set, found.slice(4, -1)) : found; };
const rgb = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16));
const light = parts => parts.map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4).reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
const contrast = (ink, ground) => { const [high, low] = [light(ink), light(ground)].sort((a, b) => b - a); return (high + .05) / (low + .05); };
const dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;

test('the header reads name, then state, then number and branch, and all of it at 4.5:1 or more', () => {
  assertRule(workspace, '.panel-name', { color: 'var(--text-1)', 'font-weight': '600' });
  for (const quiet of ['.panel-index', '.panel-name small']) assert.deepEqual([workspace.rule(quiet).color, workspace.rule(quiet).background], ['var(--text-3)', undefined], quiet);
  assert.equal(workspace.rule('.status-badge.is-complete'), undefined, 'a seen round is grey words with a green dot');
  assertRule(workspace, '.status-badge.is-complete .status-dot', { color: 'var(--success)' });
  for (const [tone, ink] of [['--running', '--running'], ['--success', '--success-text'], ['--danger', '--danger-text']]) {
    const state = { '--running': 'working', '--success': 'review', '--danger': 'error' }[tone];
    assertRule(workspace, `.status-badge.is-${state}`, { color: `var(${ink})`, background: `color-mix(in srgb, var(${tone}) var(--tag-mix), var(--tag-ground))` });
    const base = rgb(value(dark, '--bg-card')), tint = rgb(value(dark, tone)).map((part, at) => part * .14 + base[at] * .86);
    assert.ok(contrast(rgb(value(dark, ink)), tint) >= 4.5, state);
  }
  for (const [ink, ground] of [['--text-3', '--bg-card'], ['--text-3', '--bg-hover'], ['--text-2', '--bg-selected'], ['--text-3', '--bg-menu']])
    assert.ok(contrast(rgb(value(dark, ink)), rgb(value(dark, ground))) >= 4.5, `${ink} on ${ground}`);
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
  assert.match(workspace.rule(`${CARD}.has-unread:not([data-focus-flight], .drag-source) .panel-signal`).animation, /^signal-breathe 2\.5s steps\(10, jump-none\) infinite$/);
  const breath = workspace.blocks.filter(({ context }) => context.includes('@keyframes signal-breathe'));
  assert.deepEqual(breath.map(({ properties }) => properties.opacity), ['.25', '1'], 'the steps are counted between two keyframes, so a third one draws the cards that much more often');
  assertRule(start, '.lead-start-mark', { animation: 'lead-start-mark-in var(--motion-enter) var(--ease-out) var(--motion-enter) backwards' });
});

// ---- the edges: lines that meet, a hint that covers nothing, a lifted card's shadow ----
const settings = readCss('src/features/settings/settings.css'), seats = readCss('src/features/agents/seats-dialog.css');
const px = value => parseFloat(value);

test('the drag hint stands inside the 40px title bar, clear of every card, and at the foot when the bar is away', () => {
  const hint = workspace.rule('.reorder-hint'), bar = px(readCss('src/shared/styles/styles.css').rule('.titlebar').height);
  const control = px(readCss('src/shared/styles/themes.css').blocks.find(({ properties }) => properties['--h-control']).properties['--h-control']);
  assert.equal(hint.height, 'var(--h-control)');
  assert.ok(px(hint.top) + control <= bar);
  const foot = { top: 'auto', right: 'auto', bottom: 'var(--space-4)', left: '50%', transform: 'translateX(-50%)' };
  assertRule(workspace, ':is(.app-shell.titlebar-auto, .titlebar:has(.search-input) ~ .workspace-layout) .reorder-hint', foot);
});

test('in a narrow window the drag hint stands before the window buttons, not over the tabs, and a lifted card shows no focus ring', () => {
  const narrow = workspace.rule('.reorder-hint', '@media (max-width: 1000px)'), buttons = 3 * px(styles.rule('.window-actions .icon-button').width);
  assert.deepEqual([narrow.left, narrow.transform, px(narrow.right)], ['auto', 'none', buttons + 8]);
  // English is the longer: 全部项目 ends before 323px (the way back to a project leaves for the drag, App.tsx), and the hint is 303px wide, measured in the window.
  assert.ok(820 - px(narrow.right) - 303 > 323 + 8 && 1001 / 2 - 303 / 2 > 323 + 8);
  assertRule(workspace, '.agentrix.is-reordering .drag-source .panel-name', { outline: 'none' });
  assertRule(workspace, '.panel-name', { 'border-radius': 'var(--radius-control)' });
});

test('the settings’ controls end on one line from page to page, and the close cross and the footer’s words stand on lines of the page', () => {
  const pane = settings.rule('.settings-pane'), side = px(pane.padding.split(' ')[1]), bar = px(readCss('src/shared/styles/styles.css').rule('::-webkit-scrollbar').width);
  assert.equal(pane.overflow, 'auto scroll', 'the scrollbar’s room is there on a page that fits');
  assert.equal(px(settings.rule('.settings-close').right), side + bar - 10);
  assertRule(settings, '.dialog-heading > .icon-button', { 'margin-right': '-10px' });
  const narrow = '@media (max-width: 900px)';
  assert.equal(px(settings.rule('.settings-close', narrow).right), px(settings.rule('.settings-main-head, .settings-pane', narrow)['padding-inline']) + bar - 10);
  const item = settings.rule('.settings-nav button'), foot = settings.rule('.settings-sidebar-footer .text-button'), inset = px(settings.rule('.settings-sidebar-footer').padding.split(' ')[1]);
  assert.equal(inset + px(foot.padding.split(' ')[3]) + 16 + px(foot.gap), px(item.padding.split(' ')[1]) + 18 + px(item.gap));
});

test('a message in the settings stands in the dialog’s own corner, not over the chat input behind it', () => {
  const box = settings.rule('.settings-dialog.settings-paned'), [width, height] = [box.width, box.height].map(size => /^min\((\d+px|max\(760px, 72vh\)), calc\(100v[wh] - 40px\)\)$/.exec(size)[1]);
  assertRule(styles, '.settings-dialog > .notice-toast', { right: `calc(max(20px, (100vw - ${width}) / 2) + var(--space-4))`, bottom: `calc(max(20px, (100vh - ${height}) / 2) + var(--space-4))` });
});

test('a lifted role card casts a window’s shadow, as a lifted project card does, and the team window has a solid edge', () => {
  assertRule(seats, '.seats-team-grid.is-reordering .seats-team-card.drag-source::after', { 'box-shadow': 'var(--shadow-dialog)' });
  assertRule(seats, '.seats-team-slot.drag-placeholder::before', { background: 'var(--bg-sidebar)' });
  assertRule(seats, '.seats-dialog', { border: '1px solid var(--border)' });
});

test('beside the explorer the pane’s first line, its menu button and the explorer’s first line stand on one line', () => {
  const wide = '@media (min-width: 1001px)', focus = '.focus-mode .project-panel.has-activity';
  const header = workspace.rule(`${focus} .panel-header`, wide), pane = workspace.rule(`${focus} .activity-pane`, wide);
  const top = readCss('src/features/files/column-head.css').rule('.column-top'), pad = px(workspace.rule('.focus-mode .project-panel')['--panel-pad']);
  assert.deepEqual([top.margin.split(' ')[0], top.height], ['var(--space-3)', 'var(--h-control)']);
  const line = 12 + 32 / 2;
  assert.equal(pad + px(pane['padding-top']) + 20 / 2, line);
  const [up, , down] = header.margin.split(' ').map(px);
  assert.deepEqual([pad + up + px(workspace.rule('.project-panel')['--panel-header-height']) / 2, up + down], [line, 0], 'what lies under the header keeps its place');
});
