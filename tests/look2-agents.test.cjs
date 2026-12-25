// The look of the team's windows, worked out from the sheets in both themes: 4.5:1 for words and 3:1 for marks on the ground each really stands on, edges that show with motion
// off, a reason read whole, and focus that forced colours keep.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderToStaticMarkup } = require('react-dom/server');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { rendererLoader } = require('./helpers/hook-harness.cjs');

const pane = readCss('src/features/agents/activity-pane.css'), member = readCss('src/features/agents/member-window.css'), seats = readCss('src/features/agents/seats-dialog.css');
const themes = readCss('src/shared/styles/themes.css'), styles = readCss('src/shared/styles/styles.css');
const dark = themes.blocks.find(({ properties }) => properties['--danger-text']?.startsWith('#')).properties;
const sets = { dark, light: { ...dark, ...themes.rule(':root[data-theme="light"]') } };

// A colour as the sheets write it: a hex, a token, or a mix of two.
function color(value, set) {
  if (value.startsWith('#')) return [1, 3, 5].map(at => parseInt(value.slice(at, at + 2), 16));
  const mix = /^color-mix\(in srgb, (.+?) (\d+)%, (.+)\)$/.exec(value);
  if (!mix) return color(set[/^var\((--[\w-]+)\)$/.exec(value)[1]], set);
  const rest = color(mix[3], set);
  return color(mix[1], set).map((part, at) => part * mix[2] / 100 + rest[at] * (1 - mix[2] / 100));
}
const light = parts => parts.map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
  .reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
function reads(ink, grounds, least, what) {
  for (const [name, theme] of Object.entries(sets)) for (const ground of grounds) {
    const set = { ...theme, ...pane.rule('.activity-calls') }, [high, low] = [light(color(ink, set)), light(color(`var(${ground})`, set))].sort((a, b) => b - a);
    const found = (high + .05) / (low + .05);
    assert.ok(found >= least, `${what}, ${name} on ${ground}: ${found.toFixed(2)}`);
  }
}

const LIST = ':is(.activity-main > .activity-main-tasks[data-expanded], .activity-call-groups)';

test('the lists’ soft edges follow the scroll with motion off or reduced too', () => {
  for (const [end, edge] of [['::before', 'top'], ['::after', 'bottom']]) {
    // The stop is important, so these are too; a class more than its `:root[data-motion="…"] *` lets them win.
    assert.equal(styles.rule(`:root[data-motion="off"] *${end}`).animation, 'none !important');
    assertRule(pane, `:root[data-motion] ${LIST}${end}`, { animation: `activity-edge-${edge} linear both !important`, 'animation-timeline': 'scroll(nearest) !important' });
  }
});

test('on a selected row the time, the role and a failure read at 4.5:1, and a failure on every other ground of a row', () => {
  const quiet = pane.rule('.activity-call-rows li:has(> .activity-call-open:is(:active, [aria-pressed="true"]))')?.['--flow-faint'] ?? 'var(--flow-faint)';
  assertRule(pane, '.activity-call-rows li :is(time, .activity-row-end)', { color: 'var(--flow-faint)' });
  reads(quiet, ['--bg-selected'], 4.5, 'the time');
  reads(pane.rule('.activity-call-rows li.is-failed :is(.activity-row-icon, .activity-row-end, .activity-call-sub, .activity-call-role)').color,
    ['--bg-sidebar', '--bg-menu', '--bg-hover', '--bg-selected'], 4.5, 'a failure');
  const pressed = member.rule(':is(.member-window-task, button.member-window-step):active time') ?? member.rule('.member-window-step time');
  reads(pressed.color, ['--bg-selected'], 4.5, 'the time of a pressed row in the member window');
});

test('a meter without a known share is a dashed line at 3:1', () => {
  const meter = pane.rule('.activity-meter.is-expired');
  assert.equal(meter.opacity, undefined);
  assert.match(meter.background, /^repeating-linear-gradient\(90deg, var\(--edge\) 0 4px, transparent 4px 8px\)$/);
  reads(meter['--edge'], ['--bg-sidebar'], 3, 'the line');
});

test('the team search under the pointer and the place a lifted card left are outlined at 3:1', () => {
  reads(seats.rule('.seats-search:hover:not(:focus-within)')['border-color'], ['--bg-app', '--bg-menu', '--bg-input'], 3, 'the search');
  reads(seats.rule('.seats-team-slot.drag-placeholder::before').border.replace('1px dashed ', ''), ['--bg-app'], 3, 'the empty place');
});

test('a call’s role and state wrap instead of being cut', () => {
  const icons = { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './AgentBrandIcon': {}, './routing-role-icons.ts': {} };
  const { callItem } = rendererLoader(icons, /^\.(?!.*\.(ts|mjs|css)$)/)('src/features/agents/AgentCalls.tsx');
  const item = { id: 'a', title: 'Task', role: '执行', state: 'done', failure: { reason: 'refused', exitCode: 1 } };
  const html = renderToStaticMarkup(callItem({ row: { item, terminalId: 't', number: 1 }, now: 0, label: false, onOpen() {} }));
  assert.match(html, /<li class="activity-call-item is-done is-failed"[^]*<small class="activity-call-sub">执行 · 出错退出（代码 1）<\/small>/);
  const sub = pane.rule('.activity-call-sub');
  assert.deepEqual([sub['white-space'], sub['text-overflow'], sub.overflow, sub['overflow-wrap']], [undefined, undefined, undefined, 'anywhere']);
  assertRule(pane, '.activity-call-rows li.activity-call-item > .activity-call-body', { height: 'auto' });
});

test('every focus drawn by a shadow alone is an outline with forced colours', () => {
  for (const sheet of [pane, member, seats]) for (const { selector, context, properties } of sheet.blocks) {
    if (context.length || !/:focus/.test(selector) || !properties['box-shadow'] || properties.outline !== 'none') continue;
    assert.match(sheet.rule(selector, '@media (forced-colors: active)')?.outline ?? '', /^2px solid Highlight$/, selector);
  }
});
