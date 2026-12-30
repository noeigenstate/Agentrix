// Keyboard focus in the settings: a control that hides its own page or saves never leaves the focus on the page body.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { readCss } = require('./helpers/css-rules.cjs');

const icons = new Proxy({}, { get: () => () => null }), i18n = { t: text => text, currentLanguage: () => 'zh' };
const settle = async () => { for (let round = 0; round < 20; round++) await null; };

test('管理… puts the focus on 返回外观, and 返回外观 puts it back on 管理…; a category chosen in the sidebar moves none', t => {
  stubGlobals(t, { window: { agentrix: {} } });
  const focused = [], settings = { language: 'zh', uiZoom: null, terminalFontWeight: 400, userAvatar: '', shortcuts: {} };
  let tree;
  const view = hookHarness('src/features/settings/SettingsDialog.tsx', { '@phosphor-icons/react': icons, './i18n': i18n,
    'react-dom': { flushSync: run => { run(); draw(); } }, './VoiceSettings': {}, './ShortcutSettings': {}, './AgentsSettings': {}, './AgentRuntimeSettings': {},
    './platform': { commandShortcut: key => key }, './TerminalFontSettings': {}, './UserAvatarSetting': {}, './Select': {}, './ProjectImagesSettings': {},
    './AboutSettings': {}, './cli-names': { cliNames: () => '' } });
  const props = { settings, initialSection: 'appearance', localShell: null, agents: null, updates: null, update() {}, close() {} };
  // As in the browser: a control in a hidden page, or on one not drawn yet, takes no focus.
  const shown = name => tree.filter(node => node.type === 'section' && !node.props.hidden).flatMap(elements).find(node => node.props[name]);
  const pane = { scrollTo() {}, querySelector: selector => { const name = selector.slice(1, -1); return shown(name) ? { focus: () => focused.push(name) } : null; } };
  function draw() {
    tree = elements(view.render('SettingsDialog', props).result);
    const { ref, props: { ref: refProp = ref } } = tree.find(node => node.props.className === 'settings-pane');
    refProp.current = pane;
  }
  draw(); shown('data-project-images-open').props.onClick();
  assert.deepEqual(focused, ['data-project-images-back']);
  shown('data-project-images-back').props.onClick();
  assert.deepEqual(focused.splice(0), ['data-project-images-back', 'data-project-images-open']);
  shown('data-project-images-open').props.onClick(); focused.length = 0;
  tree.find(node => node.props['data-settings-tab'] === 'appearance').props.onClick(); draw();
  assert.ok(shown('data-project-images-open')); assert.deepEqual(focused, []);
});

// The 运行方式 page over a main process whose saves wait to be answered.
async function runtimePage(t) {
  const calls = [], answers = [], save = value => { calls.push(value); return new Promise(resolve => answers.push(resolve)); };
  stubGlobals(t, { window: { agentrix: { nativeSession: { usage: async () => ({ ok: true, value: {} }), keyStatus: async () => ({ ok: true, value: { saved: false } }),
    getSettings: async () => ({ ok: true, value: { codexAutoReset: false } }), setSettings: save, keySave: save } } } });
  const view = hookHarness('src/features/settings/AgentRuntimeSettings.tsx', { '@phosphor-icons/react': icons, './i18n': i18n, './native-words': {},
    './native-store.ts': { usageChanged() {}, useUsageRevision: () => 0 }, './Select': { Select: () => null } });
  t.after(() => view.dispose());
  const find = predicate => elements(view.render('AgentRuntimeSettings', {}).result).find(predicate);
  find(() => true); await settle();
  return { calls, answers, box: () => find(node => node.props['aria-label'] === '额度用完时自动使用重置次数'), billing: () => find(node => node.props.label === 'Claude 计费方式'),
    field: () => find(node => node.props.type === 'password') };
}

test('what saves stays enabled, so it keeps the focus, and takes no second change until the first is answered', async t => {
  const page = await runtimePage(t);
  page.box().props.onChange({ target: { checked: true } }); await settle();
  assert.deepEqual([page.box().props.disabled, page.box().props['aria-disabled'], page.box().props.checked], [false, true, true]);
  assert.deepEqual([page.billing().props.disabled, page.field().props.disabled, page.field().props.readOnly], [false, false, true]);
  page.box().props.onChange({ target: { checked: false } }); page.billing().props.onChange('api'); await settle();
  assert.equal(page.calls.length, 1); assert.equal(page.box().props.checked, true);
  page.answers[0]({ ok: false, error: 'refused' }); await settle();
  assert.deepEqual([page.box().props['aria-disabled'], page.box().props.checked, page.field().props.readOnly], [undefined, false, false]);
});

test('a key typed while something else saves is not lost by Enter', async t => {
  const page = await runtimePage(t);
  page.field().props.onChange({ target: { value: 'made-up' } });
  page.box().props.onChange({ target: { checked: true } }); await settle();
  page.field().props.onKeyDown({ key: 'Enter' }); await settle();
  assert.equal(page.field().props.value, 'made-up'); assert.equal(page.calls.length, 1);
});

test('a switch that is saving looks as a disabled one does', () => {
  const css = readCss('src/features/settings/settings.css');
  assert.deepEqual(css.rule('.setting-row input[type="checkbox"][aria-disabled="true"]'), { opacity: '.45', cursor: 'not-allowed' });
});

test('恢复默认 of the shortcuts stays enabled with nothing to restore, so it keeps the focus, and then does nothing', t => {
  stubGlobals(t, { window: { addEventListener() {}, removeEventListener() {}, agentrix: { shortcutRecording() {} } } });
  const view = hookHarness('src/features/shortcuts/ShortcutSettings.tsx',
    { './i18n': i18n, './shortcuts': rendererLoader()('src/features/shortcuts/shortcuts.ts') });
  t.after(() => view.dispose());
  const saved = [];
  const restore = shortcuts => elements(view.render('ShortcutSettings', { settings: { shortcuts }, update: patch => saved.push(patch) }).result)
    .find(node => node.type === 'button' && node.props.children === '恢复默认').props;
  assert.equal(restore({ settings: 'Ctrl+Alt+K' })['aria-disabled'], undefined);
  restore({ settings: 'Ctrl+Alt+K' }).onClick();
  assert.deepEqual([restore({}).disabled, restore({})['aria-disabled']], [undefined, true]);
  restore({}).onClick();
  assert.deepEqual(saved, [{ shortcuts: {} }]);
  assert.deepEqual(readCss('src/features/settings/settings.css').rule('.shortcut-settings .text-button[aria-disabled="true"]'),
    { color: 'var(--text-3)', cursor: 'not-allowed' });
});

test('恢复默认 of the owner’s picture goes away with it and leaves the focus on 上传图片', t => {
  const order = [], view = hookHarness('src/features/settings/UserAvatarSetting.tsx', { '@phosphor-icons/react': icons, './i18n': i18n, './avatar-image': { AVATAR_TYPES: [] } });
  t.after(() => view.dispose());
  const button = label => elements(view.render('UserAvatarSetting', { avatar: 'data:made-up', update: value => order.push(['saved', value]) }).result)
    .find(node => node.type === 'button' && node.props.children === label);
  const upload = button('上传图片'), { ref, props: { ref: refProp = ref } } = upload;
  refProp.current = { focus: () => order.push('focus') };
  button('恢复默认').props.onClick();
  assert.deepEqual(order, ['focus', ['saved', '']]);
});
