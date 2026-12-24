// A failed save while the settings are open: said once, over the settings, and the hotwords typed stay in their box.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { appView } = require('./helpers/app-view.cjs');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { settingsView } = require('./helpers/settings-view.cjs');

const icons = new Proxy({}, { get: () => () => null });
const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const settle = async () => { for (let turn = 0; turn < 24; turn++) await null; };
// A set: a page already listed whole holds each of its nodes again under its parents.
const toasts = tree => [...new Set(elements(tree).map(node => node.props))].filter(({ role, className }) => role === 'alert' && /\berror-toast\b/.test(className));
const words = toast => elements(toast.children).find(node => node.type === 'span').props.children;

function app(t, settings) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = appView(t, { bridge: { settings }, './i18n': { t: fill, applyLanguage() {} } });
  const dialog = () => view.render().find(node => node.type === view.SettingsDialog);
  return { ...view, dialog, open: () => { view.listeners.get('agentrix:open-settings')({}); return dialog(); } };
}

test('the message of a failed save goes to the open settings and back to its place as they close, never in two', async t => {
  const { render, dialog, open } = app(t, async () => ({ ok: false, error: '磁盘已满' }));
  assert.equal(open().props.update({ fontSize: 14 }), undefined, 'the callers get what they got');
  await settle();
  assert.equal(toasts(render()).length, 0, 'not behind the settings');
  assert.deepEqual(toasts(dialog().props.notice).map(words), ['磁盘已满']);
  dialog().props.close();
  assert.deepEqual([dialog(), toasts(render()).map(words)], [undefined, ['磁盘已满']]);
  toasts(open().props.notice)[0].children.at(-1).props.onClick();
  assert.equal(toasts(dialog().props.notice).length, 0, 'closed by its button there too');
});

test('a save that fails says so in the words its field gives, refused or thrown', async t => {
  const answers = [async () => ({ ok: false, error: '磁盘已满' }), async () => { throw new Error('gone'); }, async () => ({ ok: true })];
  const { dialog, open } = app(t, () => answers.shift()()), said = [];
  open();
  for (const patch of [{ voiceHotwords: 'a' }, { voiceHotwords: 'b' }]) {
    dialog().props.update(patch, error => `没有保存：${error}`); await settle();
    said.push(...toasts(dialog().props.notice).map(words));
  }
  assert.deepEqual(said, ['没有保存：磁盘已满', '没有保存：Error: gone']);
  dialog().props.update({ voiceHotwords: 'c' }, () => assert.fail('it was saved')); await settle();
});

test('the settings window holds the message inside itself, where it can be read and closed', t => {
  const { render } = settingsView(t), { createElement } = require('react');
  const tree = render({ settings: {}, initialSection: 'terminal', close() {}, update() {}, notice: createElement('div', { role: 'alert' }) });
  assert.equal(tree.find(node => node.type === 'dialog').props.children.at(-1).props.role, 'alert');
});

test('hotwords whose save failed stay in the box, also when an earlier save ends after them, and the message says they are not saved', t => {
  const file = 'src/features/voice/VoiceSettings.tsx', saves = [];
  const h = hookHarness(file, { '@phosphor-icons/react': icons, './i18n': { t: fill }, './shortcuts': { shortcut: () => '' },
    './Select': { Select: () => null }, './voice-input': { useVoice: () => ({ model: null }) } }, { memo: view => view });
  t.after(() => h.dispose());
  const row = value => elements(h.render('VoiceSettings', { settings: { voiceHotwords: value }, update: (...save) => saves.push(save) }).result)
    .find(node => node.type.name === 'VoiceHotwordsSetting');
  h.load(file).Hotwords = row('').type;
  const box = value => elements(h.render('Hotwords', row(value).props).result).find(node => node.type === 'textarea').props;
  const leaveWith = text => { box('').onChange({ target: { value: text } }); box('').onBlur(); };
  leaveWith('svg'); leaveWith('svg bug');
  assert.equal(box('svg').value, 'svg bug', 'the first save ended; the second is to fail');
  box('svg').onBlur();
  assert.deepEqual(saves.map(([patch]) => patch.voiceHotwords), ['svg', 'svg bug', 'svg bug'], 'left again, it is tried again');
  assert.equal(saves[1][1]('磁盘已满'), '没有保存：磁盘已满');
});
