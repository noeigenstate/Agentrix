const fs = require('node:fs');
const path = require('node:path');
const { minWidth, minHeight } = require('../window-zoom.json');
const { APP_NAME } = require('../shared/app-name.cjs');
const electronDir = path.join(__dirname, '..');

function createMainWindow({ BrowserWindow, t, windowBackgroundColor, root, process = globalThis.process }) {
  return new BrowserWindow({
    width: 1500, height: 940, minWidth, minHeight,
    title: APP_NAME, backgroundColor: windowBackgroundColor(),
    // macOS keeps its own window buttons over the title bar; Windows draws them in the page.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 12 } } : { frame: false }),
    show: false, icon: path.join(root, 'assets/icon.png'),
    webPreferences: { preload: path.join(electronDir, 'preload.cjs'), nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true,
      spellcheck: false, backgroundThrottling: false,
      // Windows pauses the page while others cover it (window-events.cjs), its drawing only: slowed, the chained timers that parse a terminal's output would
      // fall ever further behind it.
      ...(process.platform === 'win32' && { additionalArguments: ['--disable-background-timer-throttling'] }) },
  });
}

// Windows shows a window above the others even without the focus: this one goes right above the lowest of them.
async function putBehind(desktopCapturer, window) {
  try {
    const shown = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } });
    if (window.isDestroyed() || window.isFocused()) return;
    const lowest = shown.findLast(({ id }) => id !== window.getMediaSourceId());
    if (lowest) window.moveAbove(lowest.id);
  } catch (error) { console.error('Window not put behind the others:', error); }
}

function openMainWindow(host, shellIcon) {
  const { store, applyNativeTheme, registerMacTitlebar, t, send, broadcast, process = globalThis.process,
    appUserModelId, relaunchDisplayName, app, root, registerWindowZoom, screen, createDashboard, BrowserWindow, ipcMain, devUrl,
    dashboard, windowBackgroundColor, registerWindowContents, Menu,
    clipboard, previewResources, pictureFrom, registerWindowLifecycle, requestQuit, report, updateIndicators } = host;
  applyNativeTheme();
  const window = host.window = createMainWindow(host);
  host.macTitlebar = registerMacTitlebar({ window, t, send, broadcast, getShortcuts: () => store.settings.shortcuts });
  if (process.platform === 'win32') window.setAppDetails({ appId: appUserModelId, appIconPath: shellIcon, appIconIndex: 0,
    relaunchCommand: app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${root}"`,
    relaunchDisplayName,
  });
  host.windowZoom = registerWindowZoom({ window, screen, getZoom: () => store.settings.uiZoom, broadcast });
  host.dashboardWindow = createDashboard({ app, root, BrowserWindow, ipcMain, devUrl, t, records: dashboard,
    getProjects: () => store.projects, getSettings: () => store.settings, getMainWindow: () => window,
    getUiZoom: () => host.windowZoom?.percent ?? 100, backgroundColor: windowBackgroundColor });
  registerWindowContents({ window, Menu, clipboard, previewResources, pictureFrom, devUrl, t,
    getActiveTerminal: () => host.activeTerminal, getActiveFileTree: () => host.activeFileTree, getShortcuts: () => store.settings.shortcuts,
    isRestarting: () => host.updateManager.getState().restarting });
  registerWindowLifecycle({ window, openAs: host.openAs, putBehind: shown => putBehind(host.desktopCapturer, shown), getSettings: () => store.settings, isQuitting: () => host.quitting, hasTray: () => !!host.tray,
    requestQuit, report, send, updateIndicators, showRendererFailure: host.showRendererFailure, onRendererReset: host.resetRenderer,
    onPreventUnload: () => { host.quitting = false; host.updatesIpc?.cancelInstall?.(); }, clearAttention: () => clearTimeout(host.attentionTimer) });
}

// Starting Git holds main for some 12 ms a project on Windows, and the page needs main for its files and its workspace.
// So the branches wait until the first cards are drawn, then come one project at a time with room for main's other work between.
const BRANCH_DELAY = 500, BRANCH_GAP = 50;
function captureBranches(host) {
  const waiting = [...host.store.projects];
  const next = () => {
    if (host.quitting) return;
    const project = waiting.shift();
    if (host.store.projects.includes(project)) host.captureBranch(project);
    if (waiting.length) setTimeout(next, BRANCH_GAP);
  };
  if (waiting.length) setTimeout(next, BRANCH_DELAY);
}

function loadMainWindow(host) {
  const { Tray, trayImage, t, trayMenu, showWindow, Menu, process = globalThis.process, macMenu, window, devUrl } = host;
  const tray = host.tray = new Tray(trayImage('icon.png'));
  tray.setToolTip(APP_NAME);
  trayMenu();
  tray.on('click', () => showWindow());
  Menu.setApplicationMenu(process.platform === 'darwin' ? macMenu() : null);
  return window.loadURL(devUrl || 'agentrix://app/index.html').then(() => { captureBranches(host); });
}

// The folder Agentrix was asked to open from a command line (`agentrix` in a terminal, or a second launch): the first
// argument after the program (and, unpackaged, after the app path) that is an existing directory, resolved against the
// directory the launch came from. Flags (Chromium's and Node's included) are never a folder. Unpackaged, the app path is
// the first argument that is not a flag, wherever it stands: `electron --inspect=0 <app>` puts flags before it.
function launchFolder(argv, cwd = process.cwd(), { packaged = true } = {}) {
  let appPath = !packaged;
  for (const arg of argv.slice(1)) {
    if (typeof arg !== 'string' || !arg || arg.startsWith('-')) continue;
    if (appPath) { appPath = false; continue; }
    const folder = path.resolve(cwd, arg);
    try { if (fs.statSync(folder).isDirectory()) return folder; } catch { }
  }
  return null;
}

function registerLaunchRequests(host) {
  const { app, t, report, broadcast, showWindow } = host;
  const folderOf = (argv, cwd) => launchFolder(argv, cwd, { packaged: app.isPackaged });
  let initialId = null, pending = [];

  function add(folder) {
    const { project } = host.store.add(folder);
    host.projectImageAuto.enqueue(project);
    broadcast();
    return project.id;
  }

  function addFromSecondLaunch(folder) {
    try { return add(folder); }
    catch (error) {
      report(t('添加项目失败：{error}', { error: t(String(error?.message || error)) }));
      return null;
    }
  }

  app.on('second-instance', (_event, argv, cwd) => {
    const folder = folderOf(argv, cwd);
    if (!folder) return showWindow();
    if (pending) pending.push(folder);
    else showWindow(addFromSecondLaunch(folder));
  });

  return {
    openInitial(argv, cwd) {
      const folder = folderOf(argv, cwd);
      if (folder) initialId = add(folder);
    },
    // The window asks after subscribing to workspace changes, focus and errors. Give it just one focus target.
    takeLaunchProject() {
      if (!pending) return null;
      let id = initialId;
      for (const folder of pending) id = addFromSecondLaunch(folder) ?? id;
      if (pending.length) showWindow();
      pending = null;
      return id;
    },
  };
}

module.exports = { createMainWindow, openMainWindow, loadMainWindow, launchFolder, registerLaunchRequests };
