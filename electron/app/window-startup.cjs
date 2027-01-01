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
    requestQuit, report, send, updateIndicators, showRendererFailure: host.showRendererFailure, onRendererReset: host.resetRenderer, log: host.log,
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

// What stopped the start is shown, and the app ends. A quit in the first moments closes the window while its page still loads, which is no
// failed start: a box about it would hold the quit back.
function startFailed({ quitting, leave, dialog, t, app }, error) {
  if (quitting) return;
  leave();
  dialog.showErrorBox(t('Kapelo 无法启动'), t(String(error?.stack || error)));
  app.exit(1);
}

// The folder Agentrix was asked to open from a command line (`agentrix` in a terminal, or a second launch): the first
// argument after the program (and, unpackaged, after the app path) that is an existing directory, resolved against the
// directory the launch came from. Flags (Chromium's and Node's included) are never a folder. Unpackaged, the app path is
// the first argument that is not a flag, wherever it stands: `electron --inspect=0 <app>` puts flags before it.
// locate: of WorkspaceStore's locator, whose answer it gives; main goes on while a network folder does not answer.
async function launchFolder(argv, cwd = process.cwd(), { packaged = true, locate }) {
  let appPath = !packaged;
  for (const arg of argv.slice(1)) {
    if (typeof arg !== 'string' || !arg || arg.startsWith('-')) continue;
    if (appPath) { appPath = false; continue; }
    try {
      const folder = await locate(path.resolve(cwd, arg));
      if (folder.stat.isDirectory()) return folder;
    } catch { }
  }
  return null;
}

// How long a launch, and the window, wait for the folders asked for before: one that does not answer holds up neither.
const ANSWER_MS = 1500;
function answered(opening) {
  let timer;
  return Promise.race([opening, new Promise(resolve => { timer = setTimeout(resolve, ANSWER_MS); })]).finally(() => clearTimeout(timer));
}

function registerLaunchRequests(host) {
  const { app, t, report, broadcast, showWindow } = host;
  // started: the workspace is there. asked: the window has asked for its project, so it hears errors. pending: the second launches before that.
  const started = Promise.withResolvers(), asked = Promise.withResolvers();
  let pending = [], turn = Promise.resolve(), places = 0, last = 0, target = null, given = false;
  const folderOf = async (argv, cwd) => {
    // Made as the launch asks, so a project removed from then on stays removed.
    const locate = host.store?.locator();
    await started.promise;
    return launchFolder(argv, cwd, { packaged: app.isPackaged, locate: locate ?? host.store.locator() });
  };

  // None for a folder that failed, or whose project was removed after the launch asked for it.
  function add(folder) {
    try {
      const { project } = host.store.add(folder);
      if (!project) return null;
      host.projectImageAuto.enqueue(project);
      broadcast();
      return project.id;
    } catch (error) {
      void asked.promise.then(() => report(t('添加项目失败：{error}', { error: t(String(error?.message || error)) })));
      return null;
    }
  }

  // The folders are added in the order they were asked for. One that answers only after a later one is open is added without taking the window to it.
  function open(looked) {
    const place = ++places, before = turn;
    const opening = Promise.all([looked, before]).then(([folder]) => {
      if (!folder) return;
      const id = add(folder);
      if (!id || place < last) return;
      last = place;
      if (given) showWindow(id); else target = id;
    });
    turn = answered(opening);
  }

  // The window comes forward at once, and goes to the folder's project once the folder has answered.
  app.on('second-instance', (_event, argv, cwd) => {
    showWindow();
    const looked = folderOf(argv, cwd);
    if (pending) pending.push(looked); else open(looked);
  });

  return {
    openInitial(argv, cwd) {
      open(folderOf(argv, cwd));
      started.resolve();
    },
    // The window asks after subscribing to workspace changes, focus and errors. Give it just one focus target.
    async takeLaunchProject() {
      if (!pending) return null;
      const waiting = pending;
      pending = null;
      asked.resolve();
      waiting.forEach(open);
      await turn;
      given = true;
      if (waiting.length) showWindow();
      return target;
    },
  };
}

module.exports = { createMainWindow, openMainWindow, loadMainWindow, startFailed, launchFolder, registerLaunchRequests };
