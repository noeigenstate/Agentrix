const { hookHarness } = require('./hook-harness.cjs');
const { elements } = require('./renderer-fixtures.cjs');

function settingsView(t) {
  const AgentRuntimeSettings = () => null;
  const view = hookHarness('src/features/settings/SettingsDialog.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => () => null }), './i18n': { t: text => text, currentLanguage: () => 'en' },
    './VoiceSettings': { VoiceSettings: () => null }, './shortcuts': { shortcut: () => '' }, './ShortcutSettings': {}, './AgentsSettings': {},
    './AgentRuntimeSettings': { AgentRuntimeSettings }, './platform': { commandShortcut: key => '⌘' + key }, './TerminalFontSettings': {}, './UserAvatarSetting': {},
    './ThemeSetting': {}, './Select': {}, './ProjectImagesSettings': {}, './AboutSettings': {}, './cli-names': { cliNames: () => 'Claude Code, Antigravity and Codex' },
  });
  t.after(() => view.dispose());
  const render = props => elements(view.render('SettingsDialog', { ...props, settings: props.settings }).result);
  return { render, AgentRuntimeSettings };
}

module.exports = { settingsView };
