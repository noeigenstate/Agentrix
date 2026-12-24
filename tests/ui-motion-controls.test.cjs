const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss } = require('./helpers/css-rules.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');

const MOVED = ['src/shared/styles/styles.css', 'src/shared/Select.css', 'src/features/settings/settings.css', 'src/features/files/file-popup.css',
  'src/features/files/files.css', 'src/features/agents/subagent-chip.css', 'src/features/workspace/workspace.css'];

test('the six motion tokens are defined once on :root', () => {
  assert.partialDeepStrictEqual(readCss('src/shared/styles/themes.css').rule(':root'), {
    '--press-ms': '90ms', '--motion-press': 'var(--press-ms)', '--motion-fast': '120ms', '--motion-enter': '160ms', '--motion-dialog': '160ms',
    '--ease-out': 'cubic-bezier(.2, .8, .2, 1)', '--ease-out-expo': 'cubic-bezier(.22, 1, .36, 1)',
  });
});

test('motion on the tokens moves only transform and opacity, in keyframes and in transitions', () => {
  for (const file of MOVED) {
    const css = readCss(file), frames = css.declarations.filter(({ context }) => context[0]?.startsWith('@keyframes '));
    assert.deepEqual(frames.filter(({ property }) => !['opacity', 'transform'].includes(property)), [], file);
    const moves = css.declarations.filter(({ property, value }) => property === 'transition' && value.includes('--motion-'));
    for (const { value } of moves) for (const part of value.split(/,(?![^(]*\))/)) assert.match(part.trim(), /^(transform|opacity) /, `${file}: ${value}`);
  }
  const styles = readCss('src/shared/styles/styles.css');
  assert.deepEqual(styles.rule(':is(.button, .icon-button, .seats-btn:not([role="tab"])):active:not(:disabled, .window-actions .icon-button)'),
    { transform: 'scale(.97)', 'transition-duration': '0s' });
  assert.equal(styles.rule('button.button:disabled').opacity, '1');
});

test('the select menu says the side it opened on once placed, and only then comes in', t => {
  const noop = () => {};
  let calls = 0;
  const trigger = { getBoundingClientRect: () => ({ top: 650, bottom: 682, left: 20, width: 120 }), closest: () => null, focus: noop };
  const menu = { style: {}, scrollHeight: 200, getBoundingClientRect: () => ({ width: 160 }), querySelector: () => null };
  const view = hookHarness('src/shared/Select.tsx', { 'react-dom': { createPortal: child => child }, '@phosphor-icons/react': { Check: noop, CaretDown: noop } },
    // Select takes its refs in one order on every render: the trigger, the menu, then the typed text.
    { useRef: initial => [{ current: trigger }, { current: menu }, { current: initial }][calls++ % 3] });
  t.after(() => view.dispose());
  stubGlobals(t, { document: { body: {}, addEventListener: noop, removeEventListener: noop }, addEventListener: noop, removeEventListener: noop,
    innerWidth: 1000, innerHeight: 700, HTMLDialogElement: class {} });
  const props = { label: 'Fixture', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], value: 'a', onChange: noop };
  elements(view.render('Select', props).result).find(node => node.props.role === 'combobox').props.onClick();
  assert.equal(elements(view.render('Select', props).result).find(node => node.props.role === 'listbox').props['data-side'], 'up');
  assert.ok(readCss('src/shared/Select.css').rule('.select-menu[data-side]').animation.startsWith('select-menu-in '));
});

test('system mode follows Windows only through the shared rule, and off stops every motion, backdrops included', () => {
  const panel = readCss('src/features/native-session/native-panel.css');
  assert.deepEqual(panel.blocks.filter(({ selector }) => selector.includes('data-motion')), [], 'no rule stops the panel in system mode by itself');
  assert.ok(panel.declarations.some(({ property, value }) => property === 'animation' && value.startsWith('native-panel-rise ')));
  const pane = readCss('src/features/agents/activity-pane.css'), reduce = '@media (prefers-reduced-motion: reduce)';
  assert.equal(pane.rule('.activity-finished-head svg', reduce), undefined, 'no bare OS rule');
  assert.deepEqual(pane.rule(':root[data-motion="system"] .activity-finished-head svg', reduce), { transition: 'none' });
  const styles = readCss('src/shared/styles/styles.css');
  for (const [selector, context] of [[':root[data-motion="off"] *::backdrop', []], [':root[data-motion="system"] *::backdrop', [reduce]]]) {
    assert.partialDeepStrictEqual(styles.rule(selector, ...context), { animation: 'none !important', transition: 'none !important' }, selector);
  }
});
