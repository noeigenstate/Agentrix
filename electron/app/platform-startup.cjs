const process = require('node:process');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { isInstalledBuild } = require('../updates.cjs');
const { windowsAppId, windowsDisplayName, registerNotificationIdentity, materializeIcon, repairShortcuts, refreshSearchIcons } = require('../windows-integration.cjs');
const { findShell, prepareZshStartup, withoutAppImage, loginShellPath, mergePath } = require('../zsh-terminal.cjs');

function configureApplication(app) {
  // Choose the lock's directory now. Only its owner may seed the development workspace.
  const profile = process.env.AGENTRIX_DATA_DIR;
  const development = !app.isPackaged && !profile;
  const userData = profile ? path.resolve(profile) : path.join(app.getPath('appData'), development ? 'Agentrix Dev' : 'Agentrix');
  app.setPath('userData', userData);
  // Downloaded voice models are shared with the installed app instead of being fetched again for a dev profile.
  const shared = development ? path.join(app.getPath('appData'), 'Agentrix') : userData;
  app.setName('Agentrix');
  const installed = isInstalledBuild(app.isPackaged, process.execPath);
  const build = { packaged: app.isPackaged, installed, profile };
  const appUserModelId = windowsAppId(build);
  if (process.platform === 'win32') app.setAppUserModelId(appUserModelId);
  function initializeDevProfile() {
    if (development) require('../dev-profile.cjs').seedDevProfile(shared, userData);
  }
  return { installed, appUserModelId, relaunchDisplayName: windowsDisplayName(build), voiceDirectory: path.join(shared, 'voice'), initializeDevProfile };
}

function prepareWindowIcon({ app, shell, root, installed, appUserModelId, relaunchDisplayName }) {
  let shellIcon = path.join(root, 'assets/icon.ico');
  if (process.platform !== 'win32') return shellIcon;
  shellIcon = materializeIcon(shellIcon, app.getPath('userData'));
  void registerNotificationIdentity({ appUserModelId, displayName: relaunchDisplayName, icon: shellIcon });
  const refreshIcons = () => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/ie4uinit.exe'), ['-show'], { windowsHide: true, timeout: 5000 }, () => {});
  if (installed && !process.env.AGENTRIX_DATA_DIR) {
    try {
      const repaired = repairShortcuts({ shell, executable: process.execPath, iconSource: shellIcon, userData: app.getPath('userData'),
        programs: path.join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs'),
        commonPrograms: process.env.ProgramData ? path.join(process.env.ProgramData, 'Microsoft/Windows/Start Menu/Programs') : null,
        desktop: app.getPath('desktop'), commonDesktop: process.env.PUBLIC ? path.join(process.env.PUBLIC, 'Desktop') : null,
      });
      shellIcon = repaired.icon;
      if (repaired.changes.length) refreshIcons();
    } catch (error) { console.warn('Windows shortcut repair:', error.message); }
  }
  if (app.isPackaged && !process.env.AGENTRIX_DATA_DIR) {
    try {
      const refreshed = refreshSearchIcons({ localAppData: process.env.LOCALAPPDATA, userData: app.getPath('userData'), iconSource: shellIcon });
      if (refreshed.changes.length) refreshIcons();
    } catch (error) { console.warn('Windows Search icon refresh:', error.message); }
  }
  return shellIcon;
}

function prepareShellIntegration({ app, integrationDir, agents }) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return { ready: Promise.resolve() };
  const startup = prepareZshStartup(path.join(app.getPath('userData'), 'zsh'), integrationDir);
  // Started from the Dock or a desktop launcher, this process may have only the system PATH; codex, claude and
  // npm are found with the login shell's. Terminals build their own from the user's start-up files.
  const ready = loginShellPath(process.platform === 'linux' ? { shell: process.env.SHELL || findShell('bash') || '/bin/bash', env: withoutAppImage(process.env) } : undefined)
    .then(value => { if (value) process.env.PATH = mergePath(value, process.env.PATH); agents.changed(); }).catch(() => {});
  return { startup, ready };
}

module.exports = { configureApplication, prepareWindowIcon, prepareShellIntegration };
