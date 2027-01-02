const { buildMacMenuTemplate } = require('./mac-menu.cjs');
const { APP_NAME } = require('../shared/app-name.cjs');
const { translate } = require('../i18n.cjs');
const { notifyOwnerWaiting, ownerDecisionsOf } = require('./owner-decisions.cjs');
const { placeWindowButtons } = require('./mac-titlebar.cjs');

// A member's wait that is back this soon is the same one: a read of its record that fails clears it for a moment (agent-calls.cjs noteWaiting).
const SAME_WAIT_MS = 10_000;

const createTranslator = getStore => (text, values) => translate(getStore()?.settings.language, text, values);

function createWindowHost(host) {
  const platform = () => host.process?.platform ?? process.platform;
  const decisions = ownerDecisionsOf(host.sessions);

  function windowBackgroundColor() { return '#101010'; }
  // macOS draws its own window parts (the full-screen title strip, menus, dialogs) in the system appearance unless given dark.
  function applyNativeTheme() { if (platform() === 'darwin') host.nativeTheme.themeSource = 'dark'; }
  function updateStoreSettings(patch) {
    const { store, sessions, updateBootstrapBackground, report, windowZoom } = host;
    const { uiZoom, language, shortcuts, claudeBackgroundTasks, autoUpdate } = store.settings || {};
    store.updateSettings(patch);
    if (claudeBackgroundTasks !== store.settings?.claudeBackgroundTasks) for (const session of sessions.values()) {
      if (session.bootstrapFile) {
        void Promise.resolve(updateBootstrapBackground(session.bootstrapFile, store.settings?.claudeBackgroundTasks)).catch(error => report(error));
      }
    }
    // The settings IPC broadcasts after applying the window's new zoom.
    if (uiZoom !== store.settings.uiZoom) {
      windowZoom?.update();
      placeWindowButtons(host);
    }
    if (autoUpdate !== store.settings.autoUpdate) host.autoInstall?.settingsChanged();
    const languageChanged = language !== store.settings.language;
    if (languageChanged) trayMenu();
    if (platform() === 'darwin' && (languageChanged || JSON.stringify(shortcuts) !== JSON.stringify(store.settings.shortcuts))) rebuildMacMenu();
  }
  let indicatorWindow = null, lastTitle = null, indicatorTray = null, lastIcon = null, lastTip = null;
  const trayIcons = new Map();
  let trayIconSource = null;

  // What of a project waits for the owner besides its questions: a request that holds a conversation, a member's approval, a member that is stuck.
  // The same facts as the page's rule (src/shared/project-state.ts), which the packaged main process cannot load.
  function waitsOf(ids) {
    return ids.flatMap(id => {
      const s = host.sessions?.get(id);
      const members = (s?.calls?.snapshot() ?? []).flatMap(({ items }) => items)
        .filter(item => item.seat && item.state !== 'done' && !item.failure && (item.awaiting || item.stuck));
      return [...(s?.cliActive && (s.needsInput?.message || s.nativeState === 'waiting') ? [`pane:${id}`] : []),
        ...members.map(item => `${item.awaiting ? 'awaiting' : 'stuck'}:${item.id}`)];
    });
  }
  // By wait: when it was seen to be over, null while it lasts.
  const waits = new Map();
  function waitBegan(current) {
    const now = Date.now();
    for (const [key, over] of waits) {
      if (over !== null ? now - over >= SAME_WAIT_MS : key.startsWith('pane:') && !current.has(key)) waits.delete(key);
      else if (over === null && !current.has(key)) waits.set(key, now);
    }
    const began = [...current].some(key => !waits.has(key));
    for (const key of current) waits.set(key, null);
    return began;
  }

  function updateIndicators() {
    const { store, window, tray, t } = host, waiting = new Set();
    const unread = store.projects.filter(p => {
      const ids = [p.id, ...(p.terminals || []).map(({ id }) => id)], own = waitsOf(ids);
      for (const key of own) waiting.add(key);
      return p.unread > 0 || own.length || decisions?.forProject(ids);
    }).length;
    if (window && !window.isDestroyed()) {
      const title = platform() === 'darwin' && window.isFullScreen() ? '' : `${unread ? `(${unread}) ` : ''}${APP_NAME}`;
      if (indicatorWindow !== window || lastTitle !== title) {
        indicatorWindow = window;
        lastTitle = title;
        window.setTitle(title);
      }
      if (!unread) window.flashFrame(false);
    }
    if (tray && !tray.isDestroyed()) {
      const iconName = unread ? 'icon-alert.png' : 'icon.png';
      const tip = unread ? t('Kapelo · {count} 个项目待查看', { count: unread }) : APP_NAME;
      const trayChanged = indicatorTray !== tray;
      if (trayChanged || lastIcon !== iconName) {
        lastIcon = iconName;
        tray.setImage(trayImage(iconName));
      }
      if (trayChanged || lastTip !== tip) {
        lastTip = tip;
        tray.setToolTip(tip);
      }
      indicatorTray = tray;
    }
    if (waitBegan(waiting)) notifyOwnerWaiting(host);
  }
  // The macOS menu bar draws an image at its own size in points, so the 256-pixel icon is scaled to fit it.
  function trayImage(name) {
    const { nativeImage, path, root } = host;
    const source = `${platform()}\0${root}`;
    if (trayIconSource?.key !== source || trayIconSource?.nativeImage !== nativeImage) {
      trayIcons.clear();
      trayIconSource = { key: source, nativeImage };
    }
    if (!trayIcons.has(name)) {
      const image = nativeImage.createFromPath(path.join(root, 'assets', name));
      trayIcons.set(name, platform() === 'darwin' ? image.resize({ width: 18, height: 18 }) : image);
    }
    return trayIcons.get(name);
  }
  // macOS: the application menu gives ⌘Q, ⌘H and ⌘M their usual meaning. Copy and paste stay with the window's
  // own key handling (before-input-event and the terminals), so there is no Edit menu to compete with it.
  function macMenu() {
    const { Menu, t, store, updateManager, send, requestQuit, report } = host;
    return Menu.buildFromTemplate(buildMacMenuTemplate({
      appName: APP_NAME, t, shortcuts: store?.settings.shortcuts,
      updateReady: updateManager?.getState().status === 'ready', command: command => {
        showWindow();
        send('menu:command', command);
      },
      quit: () => { showWindow(); requestQuit().catch(report); }, close: () => host.window?.close(),
      // A separate window: no need to show the main one. Errors reach the main window like the other main-process failures.
      openDashboard: () => host.dashboardWindow?.open().catch(report),
    }));
  }

  function rebuildMacMenu() {
    if (platform() === 'darwin') host.Menu.setApplicationMenu(macMenu());
  }

  // Rebuilt when the language changes; Electron menus keep the labels they were built with.
  function trayMenu() {
    const { tray, Menu, t, requestQuit, report } = host;
    if (!tray || tray.isDestroyed()) return;
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: t('打开 Kapelo'), click: () => showWindow() },
      { type: 'separator' },
      { label: t('退出应用'), click: () => { showWindow(); requestQuit().catch(report); } },
    ]));
  }

  function showWindow(id) {
    const { window, send } = host;
    if (!window || window.isDestroyed()) return;
    window.show();
    if (window.isMinimized()) window.restore();
    window.focus();
    if (id) send('project:focus', id);
  }

  function notifyCompletion() {
    const { window } = host;
    if (!window || window.isDestroyed() || window.isFocused()) return;
    window.flashFrame(true); clearTimeout(host.attentionTimer);
    host.attentionTimer = setTimeout(() => { if (host.window && !host.window.isDestroyed()) host.window.flashFrame(false); }, 9000);
    host.attentionTimer.unref?.();
  }

  function updateListener() {
    let menuUpdateReady = false;
    return state => {
      host.updatesIpc?.onStateChange(state);
      host.autoInstall?.stateChanged();
      host.send('updates:changed', state);
      const ready = state.status === 'ready';
      if (ready !== menuUpdateReady) {
        menuUpdateReady = ready;
        rebuildMacMenu();
      }
    };
  }

  decisions?.bindHost({
    get window() { return host.window; },
    get attentionTimer() { return host.attentionTimer; }, set attentionTimer(value) { host.attentionTimer = value; },
  });

  return { windowBackgroundColor, applyNativeTheme, updateStoreSettings, updateIndicators,
      trayImage, macMenu, rebuildMacMenu, trayMenu, showWindow, notifyCompletion, updateListener };
}

module.exports = { createWindowHost, createTranslator };
