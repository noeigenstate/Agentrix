// The About page's automatic install: its row, and what the status line of a downloaded version says.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { hookHarness } = require('./helpers/hook-harness.cjs');
const { elements } = require('./helpers/renderer-fixtures.cjs');
const { readCss, assertRule } = require('./helpers/css-rules.cjs');

const ready = { supported: true, currentVersion: '1.7.5', distribution: 'installed', status: 'ready', version: '1.7.6', percent: 100, error: null,
  channel: 'stable', agreementVersion: '1', agreed: false };
const common = { '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './Select': {}, './i18n': { currentLanguage: () => 'zh',
  t: (text, values) => text.replace('{version}', values?.version).replace('{time}', values?.time) } };

function about(t, props) {
  const view = hookHarness('src/features/settings/AboutSettings.tsx', { ...common, './ReleaseNotes': {}, './BetaAgreementDialog': {}, './beta-agreement': {} });
  t.after(() => view.dispose());
  const nodes = elements(view.render('AboutSettings', { autoUpdate: false, ...props }).result);
  return {
    line: nodes.find(node => node.props.role === 'status').props.children,
    box: nodes.find(node => node.props.type === 'checkbox'),
    row: nodes.find(node => node.type === 'label'),
    install: nodes.find(node => node.type === 'button' && node.props.children === '重启并安装更新'),
  };
}

test('the row is a labelled switch that shows the setting and saves the new value, only where the build updates itself', t => {
  const asked = [], onAutoUpdate = on => asked.push(on);
  const off = about(t, { updates: ready, onAutoUpdate }), on = about(t, { updates: ready, autoUpdate: true, onAutoUpdate });
  assert.deepEqual([off.box.props.checked, on.box.props.checked, off.row.props.className], [false, true, 'setting-row']);
  const inRow = elements(off.row);
  assert.ok(inRow.some(node => node.props.type === 'checkbox') && inRow.some(node => node.type === 'b' && node.props.children === '自动安装更新'));
  off.box.props.onChange({ target: { checked: true } }); on.box.props.onChange({ target: { checked: false } });
  assert.deepEqual(asked, [true, false]);
  assert.equal(about(t, { updates: { ...ready, supported: false, distribution: 'portable' }, autoUpdate: true }).box, undefined);
});

test('a downloaded version says how it is installed, a failed automatic install first, and always keeps the restart button', t => {
  const failed = { ...ready, autoFailed: true }, waits = { ...failed, autoRetryAt: new Date(2026, 11, 30, 2, 30).getTime() };
  for (const [updates, autoUpdate, line] of [
    [ready, false, 'v1.7.6 已下载，可在方便时重启安装。'], [ready, true, 'v1.7.6 已下载，软件空闲时会自动重启并安装。'],
    [failed, true, 'v1.7.6 没能自动装上，请手动重启安装。'], [failed, false, 'v1.7.6 没能自动装上，请手动重启安装。'],
    [waits, true, 'v1.7.6 没能自动装上，12月30日 02:30 后会再自动安装，也可以现在手动重启安装。'], [waits, false, 'v1.7.6 没能自动装上，请手动重启安装。'],
  ]) {
    const view = about(t, { updates, autoUpdate });
    assert.equal(view.line, line);
    assert.ok(view.install);
  }
});

test('Settings gives the page the setting, shows a change at once and saves it as an ordinary one', t => {
  const AboutSettings = () => null, saved = [];
  const view = hookHarness('src/features/settings/SettingsDialog.tsx', { ...common, './VoiceSettings': {}, './shortcuts': { shortcut: () => '' }, './ShortcutSettings': {},
    './AgentsSettings': {}, './AgentRuntimeSettings': {}, './platform': { commandShortcut: key => key }, './TerminalFontSettings': {}, './UserAvatarSetting': {},
    './ProjectImagesSettings': {}, './AboutSettings': { AboutSettings }, './cli-names': { cliNames: () => '' } });
  t.after(() => view.dispose());
  const settings = { language: 'zh', autoUpdate: false };
  const page = () => elements(view.render('SettingsDialog', { settings, initialSection: 'about', updates: ready, update: patch => saved.push(patch) }).result)
    .find(node => node.type === AboutSettings).props;
  assert.equal(page().autoUpdate, false);
  page().onAutoUpdate(true);
  assert.deepEqual([page().autoUpdate, saved], [true, [{ autoUpdate: true }]]);
});

test('the row fills the update card and its words give way to the switch, so long text wraps in a narrow window', () => {
  const css = readCss('src/features/settings/settings.css');
  assertRule(css, ':is(.about-channel, .update-module) > .setting-row', { 'align-self': 'stretch', padding: '0' });
  assertRule(css, ':is(.about-channel, .update-module) > .setting-row > span:first-child', { flex: '1', 'min-width': '0' });
});
