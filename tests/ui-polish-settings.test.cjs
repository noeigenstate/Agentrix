// Looks of Settings, the menus and the dialogs: menu widths, focus and disabled states, one control height, dialog titles, hint wrapping, the voice rows and
// the words for the completion glow.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');
const { en } = require('../electron/i18n.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');

const styles = readCss('src/shared/styles/styles.css'), settings = readCss('src/features/settings/settings.css'), files = readCss('src/features/files/files.css');
const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('a menu is as wide as its longest row, on one line, never wider than the window, with room before a row’s keys', () => {
  for (const menu of ['.panel-menu', '.app-menu', '.terminal-context-menu', '.explorer-context-menu']) {
    assertRule(styles, menu, { width: 'max-content', 'max-width': 'calc(100vw - 16px)' });
    assertRule(styles, `${menu} button`, { 'white-space': 'nowrap' });
  }
  assertRule(styles, '.dropdown .menu-shortcut', { 'margin-left': 'auto', 'padding-left': 'var(--space-6)' });
  assertRule(styles, '.dropdown', { padding: 'var(--space-2)', 'border-radius': 'var(--radius-panel)' });
  assertRule(styles, '.dropdown button', { gap: 'var(--space-2)', height: 'var(--h-control)', padding: '0 var(--space-3)', 'border-radius': 'var(--radius-control)' });
});

test('the file editor draws no frame when focused; its gutter’s line takes the focus colour instead', () => {
  assertRule(files, 'textarea.file-text-editor:focus-visible', { outline: 'none' }, 'the element in the selector outranks the shared ring');
  assertRule(files, '.file-editor:has(.file-text-editor:focus) .editor-gutter', { 'border-right-color': 'var(--focus-ring)' });
});

test('every button in Settings is as high as the dropdowns, and small buttons elsewhere stay 28px', () => {
  assertRule(settings, '.settings-paned .button.small', { height: 'var(--h-control)' });
  assert.equal(settings.rule('.settings-paned .button'), undefined, 'a standard button keeps its own height');
  assertRule(styles, '.button', { height: 'var(--h-control)' });
  assertRule(styles, '.button.small', { height: '28px' });
});

test('a dialog’s title is level with its close button at the source, and no dialog resets it again', () => {
  assertRule(settings, '.dialog-heading h2', { margin: '0' });
  assert.equal(settings.rule('.beta-agreement-dialog .dialog-heading h2'), undefined);
  assert.equal(files.rule('.remote-files-dialog .dialog-heading h2').margin, undefined);
});

test('a hint breaks after punctuation or a space, never inside a Chinese word', () => {
  for (const hint of ['.setting-row small', '.settings-note', '.settings-section .agents-intro', '.about-channel-note'])
    assertRule(settings, hint, { 'word-break': 'keep-all', 'overflow-wrap': 'anywhere' });
});

test('a voice row’s controls stand right on a shared line and under the words, from the left, on their own', () => {
  assertRule(settings, '.voice-model-row > span:first-child', { flex: '999 1 300px' });
  const controls = settings.rule('.voice-model-row > .voice-model-setting');
  assert.partialDeepStrictEqual(controls, { flex: '1 0 auto', 'margin-left': '31px', 'max-width': 'calc(100% - 31px)' });
  assert.equal(controls['justify-content'], undefined);
});

test('the appearance page begins with the language, then the zoom, as close to the head as every other page’s first row', t => {
  const page = settingsView(t).render({ settings: { language: 'zh', uiZoom: null, terminalFontWeight: 400 }, initialSection: 'appearance', updates: null });
  const labels = page.filter(({ props }) => props.label && props.options).map(({ props }) => props.label);
  assert.deepEqual(labels.slice(0, 2), ['语言', '界面缩放']);
  assert.equal(page.some(({ props }) => props.type === 'radio'), false, 'nothing to choose or tab through before the language');
  assert.equal(settings.rule('.settings-pane > .settings-section:first-child > .setting-row:first-child'), undefined, 'no page’s first row stands lower');
});

test('a disabled text button or menu item is 4.5:1 on its surfaces, and more than its grey says it is off', () => {
  const off = ':is(.text-button, .dropdown button):disabled';
  assertRule(styles, off, { opacity: '1', color: 'var(--text-3)' });
  assertRule(styles, `${off} > svg`, { opacity: '.45' });
  assert.equal(styles.rule('.text-button:disabled')?.outline, undefined, 'no edge of its own: it would stand out more than the buttons that work');
  assert.ok(styles.rule('.dropdown button:hover:not(:disabled)'), 'no hover fill on one that cannot be chosen');
  assert.equal(styles.rule('.dropdown button:hover'), undefined);
  assert.equal(styles.rule('.explorer-context-menu button:disabled'), undefined, 'no menu fades it again');
  const themes = readCss('src/shared/styles/themes.css'), set = themes.blocks.find(({ properties }) => properties['--text-3'] && properties['--bg-menu']).properties;
  const luminance = hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255)
    .map(part => part <= .03928 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4).reduce((sum, part, at) => sum + part * [.2126, .7152, .0722][at], 0);
  for (const ground of ['--bg-menu', '--bg-card', '--bg-sidebar']) {
    const [high, low] = [luminance(set['--text-3']), luminance(set[ground])].sort((a, b) => b - a), ratio = (high + .05) / (low + .05);
    assert.ok(ratio >= 4.5, `on ${ground}: ${ratio.toFixed(2)}:1`);
  }
});

test('the completion glow is named without a colour in both languages, and a waiting member’s tag is short in English', () => {
  for (const [file, words] of [['src/App.tsx', '呼吸光 · 等待查看'], ['src/features/guide/GuideTour.tsx', '全部做完后，卡片亮起呼吸光，你不必盯着。']]) {
    assert.ok(source(file).includes(`t('${words}')`), file);
    assert.doesNotMatch(source(file), /白色呼吸光/, file);
    assert.match(en[words], /glow/i); assert.doesNotMatch(en[words], /white|blue/i);
  }
  assert.equal(en['等你确认'], 'Needs you');
});

test('a page of Settings is parted by its groups: no line under each row, and a row’s name in the regular weight', () => {
  assert.equal(settings.rule('.setting-row')['border-bottom'], undefined);
  assertRule(settings, '.setting-row b', { 'font-weight': 'var(--fw-regular)' });
  assert.ok(settings.rule('.setting-row.starts-group'), 'a group starts under one hairline');
});
