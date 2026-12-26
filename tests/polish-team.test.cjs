// The finish of the team's windows, the settings, the guide and the SSH sign-in: where the focus starts, one title size, one label column, one inset per window.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const icons = new Proxy({}, { get: () => () => null });

// Draws the SSH dialog with its refs on stand-ins, then runs its effects as React does. Like a browser, opening the dialog focuses its first control, the cross.
function openSSH(t, kind) {
  const effects = [], page = { focused: 'page' }, at = name => ({ focus: () => { page.focused = name; } });
  const nodes = { dialog: { closest: () => null, showModal: () => { page.focused = 'cross'; } }, input: at('password') };
  const view = hookHarness('src/features/ssh/SSHAuthDialog.tsx', { '@phosphor-icons/react': icons, './i18n': { t: text => text } }, { useEffect: run => { effects.push(run); } });
  stubGlobals(t, {}, () => view.dispose());
  const drawn = elements(view.render('SSHAuthDialog', { request: { id: 'r', kind, host: 'h', message: 'm' } }).result);
  for (const { type, props } of drawn) if (props.ref && nodes[type]) props.ref.current = nodes[type];
  for (const run of effects) run();
  return page.focused;
}

test('the SSH password window opens with the cursor in the password box; a host to confirm has no box and keeps the way out first', t => {
  assert.equal(openSSH(t, 'secret'), 'password');
  assert.equal(openSSH(t, 'confirm'), 'cross');
});

const pane = readCss('src/features/agents/activity-pane.css'), seats = readCss('src/features/agents/seats-dialog.css'), member = readCss('src/features/agents/member-window.css');
const settings = readCss('src/features/settings/settings.css'), memory = readCss('src/features/team-memory/team-memory.css');
const px = value => parseFloat(value), sides = padding => { const [top, right = top, , left = right] = padding.split(' ').map(px); return [left, right]; };

test('the usage rows and the routing rows of the right pane start their values on one line, in either language, wide or narrow', () => {
  for (const [context, zh, en] of [[[], 88, 112], [['@container activity (max-width: 280px)'], 68, 80]]) {
    for (const [lang, width] of [['', zh], [':lang(en)', en]]) {
      const label = [pane.rule(`.activity-metric${lang}`, ...context)['grid-template-columns'], pane.rule(`.api-row${lang}`, ...context)['grid-template-columns'],
        pane.rule(`.activity-routing-rows${lang}`, ...context)['--routing-label-width']];
      assert.deepEqual(label.map(px), [width, width, width], `${context} ${lang}`);
    }
  }
});

test('every dialog’s title is one size, and the settings’ title, the sidebar’s and the cross share one centre', () => {
  const guide = readCss('src/features/guide/guide.css'), title = { 'font-size': 'var(--fs-verdict)', 'line-height': 'var(--lh-verdict)' };
  for (const [css, name] of [[settings, '.dialog-heading h2'], [settings, '.settings-main-head h3'], [seats, '.seats-head h2'], [guide, '.guide-content h2']]) assertRule(css, name, title);
  const short = '@media (max-height: 800px)', line = 24, text = line + px(settings.rule('.settings-main-head p').margin.split(' ')[0]) + 20;
  for (const [context, side] of [[[], settings.rule('.settings-sidebar').padding], [[short], settings.rule('.settings-sidebar', `${short} and (min-width: 641px)`)['padding-top']]]) {
    const centre = (px(settings.rule('.settings-main-head', ...context).height) - 1 - text) / 2 + line / 2;
    assert.deepEqual([px(settings.rule('.settings-close', ...context).top) + 16, px(side) + line / 2], [centre, centre], `${context}`);
  }
});

test('a window’s head and what lies under it have one inset, the scrollbar’s room counted in', () => {
  const inset = sides(member.rule('.member-window-head').padding)[0], bar = px(readCss('src/shared/styles/styles.css').rule('::-webkit-scrollbar').width);
  assert.deepEqual([...sides(member.rule('.member-window-top').padding), ...sides(member.rule('.member-window-log').padding)], Array(4).fill(inset));
  const [edge] = sides(seats.rule('.seats-toolbar').padding);
  for (const scroller of [seats.rule('.seats-library'), memory.rule('.tm-panel')]) {
    const [left, right] = sides(scroller.padding);
    assert.deepEqual([left, right + bar, scroller.overflow], [edge, edge, 'auto scroll']);
  }
});

test('a locked access level keeps its name over its hint in ink', () => {
  const locked = '.seats-role-access-option:has(input:disabled:not(:checked))';
  assertRule(seats, `${locked} .seats-role-access-name`, { color: 'var(--text-2)' });
  assertRule(seats, `${locked} > .seats-role-hint`, { color: 'var(--text-3)' });
});
