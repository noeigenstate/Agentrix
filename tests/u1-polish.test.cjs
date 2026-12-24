// U1 polish: light text tiers, the Codex permission menu's descriptions, one button font size, the narrow composer hint.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createElement } = require('react');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { selectRows } = require('./helpers/select-view.cjs');

const themes = readCss('src/shared/styles/themes.css'), styles = readCss('src/shared/styles/styles.css'), select = readCss('src/shared/Select.css');
const lum = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * c[0] + .7152 * c[1] + .0722 * c[2]; };
const contrast = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
const light = themes.rule(':root[data-theme="light"]');
const selectedRows = themes.blocks.filter(({ selector, properties }) =>
  selector.startsWith(':root[data-theme="light"] :is(') && properties['--text-3'] === 'var(--text-1)');

test('light text-3 is lighter than text-2, both pass 4.5:1 where they are used, and the dark tiers are unchanged', () => {
  const secondary = light['--text-2'], tertiary = light['--text-3'];
  assert.equal(secondary, '#5a626e');
  assert.equal(tertiary, '#69717d');
  assert.ok(lum(tertiary) > lum(secondary), 'the tertiary tier is lighter than the secondary');
  for (const bg of ['#ffffff', '#f8f9fb', '#f7f8fa', '#fafafb', '#f3f5f7', '#e9ebef']) assert.ok(contrast(secondary, bg) >= 4.5, `text-2 on ${bg}`);
  for (const bg of ['#ffffff', '#f8f9fb', '#f7f8fa', '#fafafb', '#f3f5f7']) assert.ok(contrast(tertiary, bg) >= 4.5, `text-3 on ${bg}`);
  assertRule(themes, ':root', { '--text-2': '#b5b5b5', '--text-3': '#999999' });
});

test('on a selected row light text-3 is the main text colour', () => {
  const rows = ['.select-menu li[aria-selected="true"]', '.tree-row.file-selected', '.settings-nav button[aria-current="page"]'];
  assert.ok(selectedRows.some(({ selector }) => rows.every(row => selector.includes(row))), 'a rule sets --text-3 to --text-1 on all selected rows');
});

test('the Codex permission menu gives every option a description of at most two lines, the selected one in the main text colour', () => {
  assertRule(select, '.select-option-description', { '-webkit-line-clamp': '2', 'font-size': '12px', 'line-height': '16px', color: 'var(--text-3)' });
  assertRule(select, '.select-menu li[aria-selected="true"] .select-option-description', { color: 'var(--text-1)' });
  assertRule(select, '.select-menu li[data-described="true"]', { height: 'auto' }, 'a described row grows past the 32px of a plain one');
  const en = require('../electron/locales/en.json');
  assert.equal(typeof en['不询问，不使用沙箱：Codex 可以直接运行任何命令、修改任何文件。请用在你信任的项目上。'], 'string');
});

test('every small button is 13px at 28px high, and the standard button stays 32', () => {
  assertRule(styles, '.button', { height: 'var(--h-control)', 'font-size': 'var(--fs-ui)', 'font-weight': 'var(--fw-regular)' });
  for (const selector of ['.button.small', '.titlebar-tools .button']) {
    const own = styles.rule(selector);
    assert.equal(own.height, '28px', `${selector} is 28 high`);
    assert.equal(own['font-size'], undefined, `${selector} keeps the button's 13px`);
  }
  // No stylesheet outside the reading view sets another size on a .button, but the guide's two 40px ones.
  const found = [];
  for (const dir of ['src/features', 'src/shared']) for (const file of fs.readdirSync(path.join(__dirname, '..', dir), { recursive: true })) {
    if (!file.endsWith('.css') || /(^|[\\/])reading[^\\/]*\.css$/.test(file)) continue;
    for (const { selectors, property, value } of readCss(path.join(dir, file)).declarations) {
      if (property !== 'font-size' || !/^\d+px$/.test(value) || value === '13px') continue;
      for (const selector of selectors) if (/\.button\b/.test(selector) && !/small|\.keybar|\.guide-footer/.test(selector)) found.push(`${file}: ${selector} ${value}`);
    }
  }
  assert.deepEqual(found, []);
});

test('the reading view keeps its own small buttons at 12px/32px', () => {
  const css = readCss('src/features/reading/reading.css');
  assertRule(css, '.reading-view .button.small', { height: 'var(--h-control)', 'font-size': 'var(--fs-meta)' });
});

test('Settings buttons share the one control height, the small ones too, so a row of controls lines up', () => {
  const css = readCss('src/features/settings/settings.css');
  assert.equal(css.rule('.settings-paned .button'), undefined, 'the standard button keeps the height it has everywhere');
  assertRule(css, '.settings-paned .button.small', { height: 'var(--h-control)' });
});

test('a Select option\'s description is its own element, not part of the option\'s name, and the title carries both', t => {
  const richDescription = createElement('em', null, 'Detail');
  const { rows: [row, rich, plain] } = selectRows(t, [
    { value: 'a', label: 'Name', description: 'Detail' },
    { value: 'b', label: 'Rich', description: richDescription },
    { value: 'c', label: 'Plain' },
  ], 'a');
  const children = elements(row.props.children);
  const label = children.find(node => node.props.className === 'select-option-label');
  const description = children.find(node => node.props.className === 'select-option-description');
  assert.deepEqual([label.props.children, description.props.children], ['Name', 'Detail']);
  assert.equal(row.props['aria-labelledby'], label.props.id);
  assert.equal(row.props['aria-describedby'], description.props.id);
  assert.notEqual(label.props.id, description.props.id);
  assert.equal(elements(rich.props.children).find(node => node.props.className === 'select-option-description').props.children, richDescription);
  assert.equal(rich.props.title, 'Rich');
  assert.equal(plain.props['aria-describedby'], undefined);
  assert.equal(row.props.title, 'Name\nDetail');
});
