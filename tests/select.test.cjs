const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { selectRows } = require('./helpers/select-view.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');

const filename = path.join(__dirname, '../src/shared/Select.tsx'), mod = new Module(filename, module);
mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
const originalRequire = mod.require.bind(mod);
mod.require = name => name.endsWith('.css') ? {} : name === '@phosphor-icons/react' ? {} : originalRequire(name);
mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText, filename);
const { selectMenuWidths, selectMenuLeft } = mod.exports;

// The browser resolves max-content within these bounds before its measured width is used for placement.
const menuWidth = (triggerWidth, contentWidth, windowWidth) => {
  const { minWidth, maxWidth } = selectMenuWidths(triggerWidth, windowWidth);
  return Math.min(maxWidth, Math.max(minWidth, contentWidth));
};

test('a narrow project trigger lets the longest option grow the menu while keeping left alignment', () => {
  const width = menuWidth(70, 112, 1000);
  assert.equal(width, 112, 'codepulse fits instead of being clipped to the 70px trigger');
  assert.deepEqual(selectMenuWidths(70, 1000), { minWidth: 70, maxWidth: 360 });
  assert.equal(selectMenuLeft(100, width, 1000), 100);
});

test('a menu near the right edge shifts using its measured width instead of the trigger width', () => {
  const width = menuWidth(70, 180, 1000);
  assert.equal(selectMenuLeft(900, width, 1000), 812);
  assert.equal(selectMenuLeft(812, width, 1000), 812, 'an exact fit does not shift');
  assert.equal(selectMenuLeft(4, width, 1000), 8, 'the left edge margin is preserved');
});

test('very long options hit the content cap or the available window width', () => {
  assert.equal(menuWidth(70, 2000, 1000), 360);
  assert.equal(menuWidth(70, 2000, 320), 304);
  assert.equal(selectMenuLeft(200, 304, 320), 8);
});

test('wide settings triggers remain the minimum without adding unnecessary menu width', () => {
  for (const width of [200, 250, 300, 420]) {
    assert.equal(menuWidth(width, 120, 1000), width);
  }
  assert.deepEqual(selectMenuWidths(420, 1000), { minWidth: 420, maxWidth: 420 });
});

test('the window bounds override a trigger wider than the available menu space', () => {
  assert.deepEqual(selectMenuWidths(420, 320), { minWidth: 304, maxWidth: 304 });
  assert.equal(menuWidth(420, 2000, 320), 304);
  assert.equal(selectMenuLeft(8, 304, 320), 8);
});

test('the selected option carries a check in a fixed column, and the trigger pads on the spacing scale', t => {
  const css = readCss('src/shared/Select.css');
  const { rows, Check } = selectRows(t, [{ value: 'a', label: 'First' }, { value: 'b', label: 'Second' }], 'b');
  assert.deepEqual(rows.map(row => row.props['aria-selected']), [false, true]);
  const marks = rows.map(row => elements(row.props.children).find(node => node.props.className === 'select-option-mark'));
  assert.deepEqual(marks.map(mark => mark.props['aria-hidden']), ['true', 'true']);
  assert.equal(marks[0].props.children, false);
  assert.equal(marks[1].props.children.type, Check);
  assertRule(css, '.select-option-mark', { flex: 'none', width: '16px' }, 'the slot is 16px on every row, so labels stay aligned');
  assertRule(css, '.select-trigger', { padding: '0 12px' });
});

test('arrow keys move the active descendant while selection waits for confirmation', t => {
  const noop = () => {};
  const view = hookHarness('src/shared/Select.tsx', { 'react-dom': { createPortal: child => child }, '@phosphor-icons/react': {} });
  stubGlobals(t, { document: { body: {}, addEventListener: noop, removeEventListener: noop }, addEventListener: noop, removeEventListener: noop }, view.dispose);
  const options = ['a', 'b', 'c'].map(value => ({ value, label: value, disabled: value === 'b' }));
  const props = { label: 'Pick', options, value: 'a', onChange(value) { props.value = value; } };
  const nodes = () => elements(view.render('Select', props).result);
  const trigger = () => nodes().find(node => node.props.role === 'combobox').props;
  const rows = () => nodes().filter(node => node.props.role === 'option').map(node => node.props);
  const press = key => trigger().onKeyDown({ key, preventDefault: noop });
  press('Enter');
  const ids = rows().map(row => row.id);
  assert.ok(ids.every(Boolean) && new Set(ids).size === options.length);
  assert.equal(trigger()['aria-activedescendant'], ids[0]);
  press('ArrowDown');
  assert.equal(trigger()['aria-activedescendant'], ids[2]);
  assert.deepEqual(rows().map(row => row['aria-selected']), [true, false, false]);
  press('Enter');
  assert.equal(trigger()['aria-activedescendant'], undefined); assert.equal(props.value, 'c');
});

test('a wide settings trigger never gets a menu wider than itself', () => {
  assert.deepEqual(selectMenuWidths(300, 1000), { minWidth: 300, maxWidth: 300 });
  assert.deepEqual(selectMenuWidths(199, 1000), { minWidth: 199, maxWidth: 360 }, 'a narrow trigger may still grow to its options');
});

test('a menu opens up when the space below cannot show every option and the space above can; it scrolls only when neither side fits', () => {
  const { selectMenuSide } = mod.exports;
  assert.deepEqual(selectMenuSide(230, 400, 200), { up: false, maxHeight: 280 }, 'room below: down');
  assert.deepEqual(selectMenuSide(230, 150, 300), { up: true, maxHeight: 280 }, 'below clips the last option, above shows all: up');
  assert.equal(selectMenuSide(230, 220, 260).up, true, 'below is 10px short even though it is the bigger-looking gap');
  assert.deepEqual(selectMenuSide(230, 120, 100), { up: false, maxHeight: 120 }, 'neither fits: the larger side, scrolling');
  assert.deepEqual(selectMenuSide(230, 100, 150), { up: true, maxHeight: 150 });
});

test('a selected disabled option keeps the muted colour in every theme: no rule hands its row the selected text colour', () => {
  const select = readCss('src/shared/Select.css'), themes = readCss('src/shared/styles/themes.css');
  // The light theme makes text-3 the main text colour on a selected row; a disabled row has no fill and must stay muted.
  const offenders = themes.blocks.filter(({ properties }) => properties['--text-3'] === 'var(--text-1)')
    .flatMap(({ selector }) => selector.match(/\.select-menu li[^,]*/g) ?? [])
    .filter(selector => !selector.includes(':not([aria-disabled="true"])'));
  assert.deepEqual(offenders, [], 'a selected disabled option read as an enabled selected one');
  const disabled = '.select-menu li[aria-disabled="true"]', selected = '.select-menu li[aria-selected="true"]';
  const order = select.blocks.filter(({ context }) => !context.length).map(({ selector }) => selector);
  assert.ok(order.includes(selected) && order.indexOf(disabled) > order.indexOf(selected), 'the disabled colour comes after the selected one, so it wins');
  assertRule(select, disabled, { color: 'var(--text-3)' });
});
