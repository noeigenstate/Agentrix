// The shared look of what floats and what is pressed: one shadow for menus, one for windows, one scrim, one press, 13px buttons and menus, the control and panel corners,
// and a settings window that closes only when a click both began and ended on its scrim.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');

const themes = readCss('src/shared/styles/themes.css'), styles = readCss('src/shared/styles/styles.css'), select = readCss('src/shared/Select.css');
const settings = readCss('src/features/settings/settings.css'), runtime = readCss('src/features/settings/agent-runtime-settings.css');
const seats = readCss('src/features/agents/seats-dialog.css'), popup = readCss('src/features/files/file-popup.css');
const own = { styles, select, settings, runtime, seats, popup };
const control = { 'border-radius': 'var(--radius-control)' }, panel = { 'border-radius': 'var(--radius-panel)' };

test('the shadows, the scrim and the two short times are defined once, the light theme with its own ink', () => {
  assertRule(themes, ':root', { '--shadow-pop': '0 8px 24px rgb(0 0 0 / .45)', '--shadow-dialog': '0 16px 40px rgb(0 0 0 / .45)',
    '--scrim': 'color-mix(in srgb, var(--bg-app) 72%, transparent)', '--press-ms': '90ms', '--hover-ms': '120ms' });
  assertRule(themes, ':root[data-theme="light"]', { '--shadow-pop': '0 8px 24px rgb(36 39 45 / .14)', '--shadow-dialog': '0 16px 40px rgb(36 39 45 / .18)' });
  for (const [name, css] of Object.entries(own)) {
    assert.deepEqual(css.declarations.filter(({ value }) => /(?<![\d.])(\.12s|120ms)/.test(value)), [], `${name} writes no hover time of its own`);
  }
});

test('a menu, a notice and a window take their shadow from one ring, whose fade waits for the opening to end', () => {
  const floats = ['.select-menu', '.dropdown', '.notice-toast', '.seats-menu', '.seats-nowbox', '.settings-dialog', '.file-popup', '.seats-dialog', '.member-window'];
  for (const selector of floats) {
    const list = `:is(${floats.join(', ')})`;
    assertRule(styles, list, { 'anchor-name': '--raised', 'anchor-scope': '--raised' });
    assertRule(styles, `${list}::after`, { position: 'fixed', 'border-radius': 'inherit', 'box-shadow': 'var(--shadow-pop)', 'pointer-events': 'none' });
    for (const [name, css] of Object.entries(own)) assert.equal(css.rule(selector)?.['box-shadow'], undefined, `${name}: ${selector} draws none with its colour`);
  }
  assertRule(styles, ':is(.settings-dialog, .file-popup, .seats-dialog, .member-window)::after', { 'box-shadow': 'var(--shadow-dialog)', 'animation-delay': 'var(--motion-dialog)' });
  assertRule(seats, '.seats-role-editor', { 'box-shadow': 'var(--shadow-dialog)' });
});

test('every window has the one scrim, and the team window and its menus open as Settings and the menus do', () => {
  for (const [css, selector] of [[settings, '.settings-dialog::backdrop'], [popup, '.file-popup-overlay'], [seats, '.seats-overlay'], [seats, '.seats-role-scrim']]) {
    assertRule(css, selector, { background: 'var(--scrim)' });
  }
  assertRule(seats, '.seats-overlay', { animation: 'settings-fade-in var(--motion-dialog) var(--ease-out)' });
  assertRule(seats, '.seats-dialog', { animation: 'settings-dialog-in var(--motion-dialog) var(--ease-out-expo)' });
  assertRule(seats, '.seats-menu', { animation: 'dropdown-in var(--motion-fast) var(--ease-out)' });
});

test('a pressed button sinks and a pressed row only fills, except the row already chosen', () => {
  const button = styles.blocks.find(({ properties }) => properties.transform === 'scale(.97)' && !properties.opacity);
  for (const name of ['.button', '.icon-button', '.seats-btn:not([role="tab"])']) assert.ok(button.selector.includes(name), name);
  const rows = styles.blocks.filter(({ selector, properties }) => selector.includes(':active') && properties.background === 'var(--bg-selected)');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].properties, { background: 'var(--bg-selected)', 'transition-duration': 'var(--press-ms)' });
  const pressed = ['.dropdown button', '.select-menu li', '.seats-menu-item', '.settings-nav button', '.home-nav button', '.seats-btn[role="tab"]'];
  for (const name of pressed) assert.ok(rows[0].selector.includes(name), name);
  for (const chosen of ['[aria-current]', '[aria-selected="true"]', '[aria-checked="true"]', ':disabled']) assert.ok(rows[0].selector.split(':active')[1].includes(chosen), chosen);
  assert.ok(themes.rule(':root[data-theme="light"] .settings-nav button:hover:not([aria-current], :active)'), 'the light hover gives way to the press');
});

test('a button is 13px regular and 32 high, the main one semibold, in the team window too', () => {
  assertRule(styles, '.button', { height: 'var(--h-control)', 'font-size': 'var(--fs-ui)', 'font-weight': 'var(--fw-regular)' });
  assertRule(styles, '.button.primary', { 'font-weight': 'var(--fw-strong)' });
  assertRule(seats, '.seats-btn', { height: '32px', 'font-size': 'var(--fs-ui)', 'font-weight': 'var(--fw-regular)' });
  assertRule(seats, '.seats-btn.is-primary', { 'font-weight': 'var(--fw-strong)' });
});

test('controls have the control corner, menus the panel corner', () => {
  const controls = [[select, '.select-trigger'], [select, '.select-menu li'], [settings, '.setting-row select'], [settings, '.shortcut-key'], [settings, '.settings-nav button'],
    [settings, '.setting-row.terminal-font-row input'], [runtime, '.runtime-key input'], [seats, '.seats-btn'], [seats, '.seats-gem'], [seats, '.seats-menu-item'],
    [seats, '.seats-menu-custom input'], [seats, '.seats-search'], [seats, '.seats-role-rules-toggle'], [popup, '.file-popup-folder button'], [styles, '.search-input']];
  for (const [css, selector] of controls) assertRule(css, selector, control);
  for (const [css, selector] of [[select, '.select-menu'], [seats, '.seats-menu'], [seats, '.seats-nowbox']]) assertRule(css, selector, panel);
});

test('a menu’s rows are 13px, its groups are parted by a line one can see, and a focused row keeps its ring inside', () => {
  assertRule(styles, '.dropdown button', { 'font-size': 'var(--fs-ui)' });
  assertRule(styles, '.menu-divider', { background: 'var(--border)' });
  assertRule(styles, '.dropdown button:focus-visible', { 'outline-offset': '-2px' });
  for (const selector of ['.seats-menu h3', '.seats-menu-item', '.seats-menu-item small']) assertRule(seats, selector, { 'font-size': 'var(--fs-ui)' });
});

test('Settings closes on a click that began and ended on its scrim, never on a drag over its edge', t => {
  let closed = 0;
  const { render } = settingsView(t);
  const window = render({ settings: {}, initialSection: 'appearance', update() {}, close() { closed++; } }).find(node => node.type === 'dialog').props;
  const scrim = {}, inside = {};
  // A drag's click lands on what holds both of its ends: the dialog, whichever end was inside.
  const drag = (from, to) => { window.onMouseDown({ target: from, currentTarget: scrim }); window.onMouseUp({ target: to, currentTarget: scrim });
    window.onClick({ target: from === to ? from : scrim, currentTarget: scrim }); };
  drag(inside, scrim); drag(scrim, inside); drag(inside, inside);
  assert.equal(closed, 0);
  // Let go outside the app's window: no release, no click; the next key press on a button is not that click.
  window.onMouseDown({ target: scrim, currentTarget: scrim }); window.onClick({ target: inside, currentTarget: scrim });
  assert.equal(closed, 0);
  drag(scrim, scrim);
  assert.equal(closed, 1);
});
