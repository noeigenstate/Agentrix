const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness, rendererLoader } = require('./helpers/hook-harness.cjs');
const { stubGlobals, elements } = require('./helpers/renderer-fixtures.cjs');

const fill = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);
const load = rendererLoader({}, /\/shortcuts$/), shortcuts = load('src/features/shortcuts/shortcuts.ts');

function settings(t, saved = {}) {
  let record, view; const updates = [];
  // Before the globals go back: the page's own cleanup uses them.
  t.after(() => view.dispose());
  stubGlobals(t, { window: { agentrix: { shortcutRecording() {} }, addEventListener: (_type, listener) => { record = listener; }, removeEventListener() {} } });
  view = hookHarness('src/features/shortcuts/ShortcutSettings.tsx', { './i18n': { t: fill }, './shortcuts': shortcuts });
  const draw = () => elements(view.render('ShortcutSettings', { settings: { shortcuts: saved }, update: patch => updates.push(patch) }).result);
  const button = label => draw().find(node => node.props['aria-label'] === `${label}的快捷键`);
  return { updates, draw, button,
    said: () => draw().find(node => node.props.role === 'alert')?.props.children,
    press: (code, shiftKey = false) => { draw(); record({ key: code.slice(3), code, ctrlKey: true, shiftKey, preventDefault() {}, stopPropagation() {} }); } };
}

test('the keys a terminal needs are refused where a taken key is, with what the terminal does with them', t => {
  const h = settings(t);
  h.button('搜索项目').props.onClick();
  for (const [code, shift, words] of [['KeyC', false, 'Ctrl+C 已用于「终端 · 停止命令」'], ['KeyD', false, 'Ctrl+D 已用于「终端 · 结束输入」'],
    ['KeyZ', false, 'Ctrl+Z 已用于「终端 · 暂停命令」'], ['KeyV', false, 'Ctrl+V 已用于「终端 · 粘贴」'], ['KeyC', true, 'Ctrl+Shift+C 已用于「终端 · 复制」'],
    ['KeyV', true, 'Ctrl+Shift+V 已用于「终端 · 粘贴」'], ['KeyA', true, 'Ctrl+Shift+A 已用于「终端 · 全选」']]) {
    h.press(code, shift);
    assert.equal(h.said(), words);
  }
  assert.deepEqual(h.updates, [], 'nothing is saved');
  h.press('KeyZ', true);
  assert.deepEqual(h.updates, [{ shortcuts: { search: 'Ctrl+Shift+Z' } }], 'a Shift form no terminal uses stays free');
});

test('a terminal key saved earlier still runs its action and is named as a clash beside its row; no default is one', t => {
  const h = settings(t, { overview: 'Ctrl+C' }), key = h.button('返回全部项目');
  assert.equal(key.props.children, 'Ctrl+C');
  const notes = h.draw().filter(node => node.props.className === 'form-error');
  assert.deepEqual(notes.map(note => [note.props.id, note.props.children]),
    [[key.props['aria-describedby'], '「返回全部项目」的 Ctrl+C 与「终端 · 停止命令」冲突，目前仍有效，建议换一个。']]);
  assert.equal(h.button('搜索项目').props['aria-describedby'], undefined);
  assert.deepEqual(h.updates, []);
  shortcuts.applyShortcuts({ overview: 'Ctrl+C' });
  t.after(() => shortcuts.applyShortcuts({}));
  const ran = [], terminal = { closest: () => ({ classList: { contains: name => name === 'xterm-helper-textarea' } }) };
  load('src/app-commands.ts').handleAppShortcut({ querySelector: () => null },
    { code: 'KeyC', ctrlKey: true, target: terminal, preventDefault() {}, stopPropagation() {} }, action => ran.push(action));
  assert.deepEqual(ran, ['overview']);
  assert.deepEqual(Object.values(shortcuts.DEFAULT_SHORTCUTS).filter(value => Object.hasOwn(shortcuts.TERMINAL_KEYS, value)), []);
});
