const { createContext } = require('react');
const { hookHarness } = require('./hook-harness.cjs');
const { elements, stubGlobals } = require('./renderer-fixtures.cjs');

// `dom`: what the test's page adds to the stand-in document (focus, queries, keydown listeners).
function appView(t, { project = { id: 'p', name: 'Fixture', terminals: [] }, bridge = {}, dom = {}, ...overrides } = {}) {
  const noop = () => {};
  const SettingsDialog = () => null, AgentSidebar = () => null, ProjectExplorer = () => null;
  const listeners = new Map(), workspace = { projects: [project], settings: {} };
  const subscribe = () => noop, answer = async () => ({ ok: true });
  let view;
  stubGlobals(t, {
    matchMedia: globalThis.matchMedia ?? (() => ({ matches: false })),
    document: { addEventListener: noop, removeEventListener: noop, ...dom },
    window: { addEventListener: (name, listener) => listeners.set(name, listener), removeEventListener: noop, agentrix: {
      onState(fn) { fn(workspace); return noop; },
      onFocusProject: subscribe, onError: subscribe, onUpdateState: subscribe, onAgents: subscribe,
      onFullScreen: subscribe, onSSHAuth: subscribe, onEditorClose: subscribe,
      isFullScreen: answer, getSSHAuth: answer, getAgents: answer, getUpdateState: answer, getState: answer, takeLaunchProject: answer, ...bridge,
    } },
  }, () => view?.dispose());
  view = hookHarness('src/App.tsx', {
    '@phosphor-icons/react': new Proxy({}, { get: () => noop }),
    './ProjectSwitchHud': { ProjectSwitchHud: noop }, './ProjectExplorer': { ProjectExplorer },
    './AgentCalls': { AgentTabScope: createContext(null) }, './ActivityPane': { SeatsHost: noop }, './AgentSidebar': { AgentSidebar },
    './AddProjectDialog': {}, './SSHAuthDialog': {},
    './useProjectReorder': { useProjectReorder: () => ({}) }, './subagent-splits': { pruneSplits: noop },
    './useProjectFocusMotion': { useProjectFocusMotion: () => ({ focusedId: project.id, focus: noop }) },
    './useWorkspaceAppearance': { useWorkspaceAppearance: noop }, './VoiceButton': { VoiceOverlay: noop }, './SystemLoadNotice': { SystemLoadNotice: noop },
    './i18n': { t: text => text, applyLanguage: noop }, './cli-names': { cliNames: () => 'Claude Code、Antigravity 或 Codex' }, './platform': {}, './shortcuts': { applyShortcuts: noop, shortcut: noop },
    './grid-navigation': { gridColumns: () => 1 }, './voice-input': {}, './UsageGuide': {}, './GuideTour': {},
    './AppMenu': { AppMenu: noop }, './ProjectPath': { ProjectPath: noop }, './ColumnQuestions': { ColumnQuestions: noop },
    './native-store.ts': { useNativeValue: select => select(new Map()), nativeShown: () => true }, './IconButton': { IconButton: noop },
    './file-popup': { usePopup: noop }, './ProjectPanel': { ProjectCard: noop }, './keep-unchanged': require('../../src/shared/keep-unchanged.ts'),
    './SettingsDialog': { SettingsDialog }, './app-commands': {}, ...overrides,
  });
  const render = () => elements(view.render('App').result);
  render();
  return { render, listeners, SettingsDialog, AgentSidebar, ProjectExplorer, project };
}

module.exports = { appView };
