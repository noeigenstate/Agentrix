const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements, stubGlobals } = require('./helpers/renderer-fixtures.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');

const icons = new Proxy({}, { get: () => () => null }), words = { t: text => text };
const settle = async () => { for (let turn = 0; turn < 24; turn++) await null; };

test('a picture read slowly never replaces the picture or the default chosen after it', async t => {
  const reads = [], saved = [];
  const h = hookHarness('src/features/settings/UserAvatarSetting.tsx', { '@phosphor-icons/react': icons, './i18n': words,
    './avatar-image': { AVATAR_MAX_BYTES: 100, AVATAR_TYPES: ['image/png'], avatarFromFile: file => new Promise((resolve, reject) => reads.push({ file, resolve, reject })) } });
  t.after(() => h.dispose());
  const draw = () => elements(h.render('UserAvatarSetting', { avatar: 'old', update: value => saved.push(value) }).result);
  const pick = () => draw().find(node => node.type === 'input').props.onChange({ target: { files: [{ type: 'image/png', size: 1 }], value: 'x' } });
  pick(); pick();
  reads[1].resolve('second'); await settle(); reads[0].resolve('first'); await settle();
  assert.deepEqual(saved, ['second']);
  pick(); draw().filter(node => node.type === 'button').at(-1).props.onClick();
  reads[2].reject(new Error('unreadable')); await settle();
  assert.deepEqual(saved, ['second', '']);
  assert.ok(!draw().some(node => node.props.children === '这张图片无法读取'), 'nor tells its failure');
});

test('a font field left shows the saved font, also when the save failed, and typing outlives a save that ends late', t => {
  const updates = [], settings = { terminalFontFamily: 'Menlo', terminalCjkFontFamily: '' };
  const h = hookHarness('src/features/settings/TerminalFontSettings.tsx', { '@phosphor-icons/react': icons, './i18n': words, './platform': { isMac: false } });
  t.after(() => h.dispose());
  const field = () => elements(h.render('TerminalFontSettings', { settings: { ...settings }, update: patch => updates.push(patch) }).result).find(node => node.type === 'input').props;
  field().onBlur({ target: { value: 'Menlo' } });
  assert.deepEqual(updates, [], 'nothing changed, nothing saved');
  field().onChange({ target: { value: 'Fira' } });
  field().onKeyDown({ key: 'Enter', currentTarget: { value: 'Fira' } });
  field().onChange({ target: { value: 'Fira Code' } });
  settings.terminalFontFamily = 'Fira';
  assert.equal(field().value, 'Fira Code');
  field().onBlur({ target: { value: 'Fira Code' } });
  assert.deepEqual(updates, [{ terminalFontFamily: 'Fira' }, { terminalFontFamily: 'Fira Code' }]);
  assert.equal(field().value, 'Fira', 'the save of the last words failed');
});

test('Escape leaves the field being typed in before the settings go, so its words are saved', t => {
  const { render } = settingsView(t), calls = [];
  const dialog = render({ settings: {}, initialSection: 'terminal', close: () => calls.push('closed'), update() {} }).find(node => node.type === 'dialog');
  dialog.props.ref.current = { querySelector: selector => selector === ':focus' ? { blur: () => calls.push('left') } : null };
  dialog.props.onCancel();
  assert.deepEqual(calls, ['left', 'closed']);
});

test('the billing choice waits for a running connection test, whose result would be of the choice before', async t => {
  const testing = Promise.withResolvers(), ok = value => ({ ok: true, value });
  const bridge = { usage: async () => ok({}), getSettings: async () => ok({ claudeBilling: 'api' }), keyStatus: async () => ok({ saved: true }), testConnection: () => testing.promise };
  stubGlobals(t, { window: { agentrix: { nativeSession: bridge } } }, () => h.dispose());
  const h = hookHarness('src/features/settings/AgentRuntimeSettings.tsx', { '@phosphor-icons/react': icons, './i18n': words, './Select': { Select: () => null },
    './native-store.ts': { usageChanged() {}, useUsageRevision: () => 0 }, './native-words': { clockWords: () => '', connectionLines: () => [] } });
  const draw = () => elements(h.render('AgentRuntimeSettings', {}).result), locked = () => draw().find(node => node.props.label === 'Claude 计费方式').props.disabled;
  draw(); await settle(); assert.equal(locked(), false);
  draw().find(node => node.props.children === '测试连接' && node.type === 'button').props.onClick();
  assert.equal(locked(), true);
  testing.resolve(ok({})); await settle(); assert.equal(locked(), false);
});
