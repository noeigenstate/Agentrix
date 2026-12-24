const path = require('node:path');

function createLabWindow({ BrowserWindow, getSettings, getMainWindow, getUiZoom, backgroundColor, devUrl,
  root = path.resolve(__dirname, '../../..'), platform = process.platform, t }) {
  let window = null, loading = null, shown = false, lastAppearance = '';
  const url = devUrl ? `${devUrl.replace(/\/$/, '')}/lab.html` : 'agentrix://app/lab.html';
  function appearance() {
    const settings = getSettings(), main = getMainWindow();
    return { theme: settings.theme, language: settings.language,
      uiZoom: getUiZoom?.() ?? (main && !main.isDestroyed() ? main.webContents.getZoomFactor() * 100 : settings.uiZoom ?? 100) };
  }
  function sync(force = false) {
    if (!window || window.isDestroyed()) return;
    const value = appearance(), signature = JSON.stringify(value), contents = window.webContents;
    window.setBackgroundColor(backgroundColor ? backgroundColor() : value.theme === 'light' ? '#f3f5f7' : '#101010');
    if (Math.abs(contents.getZoomFactor() - value.uiZoom / 100) > 0.001 || force) contents.setZoomFactor(value.uiZoom / 100);
    if (signature !== lastAppearance || force) {
      lastAppearance = signature; window.setTitle?.(t('虚拟实验室')); contents.send('lab:appearance-changed', value);
    }
  }
  function show() {
    shown = true;
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
  }
  async function open() {
    if (!window || window.isDestroyed()) {
      const settings = getSettings();
      const created = new BrowserWindow({ width: 1180, height: 820, minWidth: 820, minHeight: 600,
        title: t('虚拟实验室'), backgroundColor: backgroundColor ? backgroundColor() : settings.theme === 'light' ? '#f3f5f7' : '#101010',
        ...(platform === 'darwin' ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 12 } } : { frame: false }),
        show: false, icon: path.join(root, 'assets/icon.png'), webPreferences: { preload: path.join(__dirname, 'preload.cjs'),
          nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, spellcheck: false, backgroundThrottling: false } });
      window = created; shown = false; lastAppearance = '';
      const contents = created.webContents; contents.setZoomMode('isolated');
      for (const event of ['will-navigate', 'will-frame-navigate', 'will-attach-webview']) contents.on(event, event => event.preventDefault());
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      // A navigation drops a zoom set before it, so it is set as the page arrives, well before its content, and again with the page's listeners in.
      for (const event of ['did-navigate', 'did-finish-load']) contents.on(event, () => { if (window === created) sync(true); });
      contents.on('zoom-changed', () => sync(true));
      for (const event of ['hide', 'minimize']) created.on(event, () => { if (!created.isDestroyed()) contents.setBackgroundThrottling?.(true); });
      for (const event of ['show', 'restore']) created.on(event, () => { if (!created.isDestroyed()) contents.setBackgroundThrottling?.(false); });
      created.once('closed', () => { if (window === created) { window = null; loading = null; lastAppearance = ''; } });
      // Shown at the first paint, the page's spinner on the theme's colour: a window shown before it has painted is filled with the system's own dark or light.
      created.once('ready-to-show', () => { if (window === created && !shown) show(); });
      let closing = null;
      created.once('close', () => { closing = new Promise(resolve => created.once('closed', resolve)); });
      loading = Promise.resolve().then(() => created.loadURL(url)).catch(error => {
        // The owner closed the window before its page was in: nothing failed. The load is refused shortly before the window is gone.
        if (closing) return closing;
        if (!created.isDestroyed()) created.close();
        throw error;
      });
    } else if (shown) show();
    const selected = window;
    await loading;
    if (selected !== window || selected.isDestroyed()) return;
    sync();
    // A window already shown is left where it is: the owner may have moved on while its content loaded.
    if (!shown) show();
  }
  return { open, sync, appearance, getWindow: () => window, url };
}

module.exports = { createLabWindow };
