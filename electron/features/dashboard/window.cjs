const path = require('node:path');

const PICTURE_MS = 1000, wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
// Settles once the page has a picture to show, at the latest after a second: a window must open even when none can be had. Right after the app
// starts a picture asked for too early fails or comes back empty, so it is asked for again.
async function picture(window) {
  const until = Date.now() + PICTURE_MS;
  while (!window.isDestroyed() && Date.now() < until) {
    const asked = window.webContents.capturePage({ x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true }).catch(() => null);
    const image = await Promise.race([asked, wait(until - Date.now())]);
    if (image && !image.isEmpty()) return;
    await wait(8);
  }
}

function createDashboardWindow({ BrowserWindow, getSettings, getMainWindow, getUiZoom, backgroundColor, devUrl,
  root = path.resolve(__dirname, '../../..'), platform = process.platform, t, onClosed = () => {}, onSeen = () => {} }) {
  let window = null, loading = null, shown = false, lastAppearance = '';
  const url = devUrl ? `${devUrl.replace(/\/$/, '')}/dashboard.html` : 'agentrix://app/dashboard.html';
  function appearance() {
    const settings = getSettings(), main = getMainWindow();
    const zoom = getUiZoom?.() ?? (main && !main.isDestroyed() ? main.webContents.getZoomFactor() * 100 : settings.uiZoom ?? 100);
    return { theme: settings.theme, language: settings.language, uiZoom: zoom };
  }
  function sync(force = false) {
    if (!window || window.isDestroyed()) return;
    const value = appearance(), signature = JSON.stringify(value);
    window.setBackgroundColor(backgroundColor ? backgroundColor() : value.theme === 'light' ? '#f3f5f7' : '#101010');
    const contents = window.webContents;
    if (Math.abs(contents.getZoomFactor() - value.uiZoom / 100) > 0.001 || force) contents.setZoomFactor(value.uiZoom / 100);
    if (signature !== lastAppearance || force) { lastAppearance = signature; contents.send('dashboard:appearance-changed', value); }
  }
  function show() {
    const first = !shown, selected = window;
    shown = true;
    if (window.isMinimized()) window.restore();
    // Until a window just shown has its first frame on the screen, Windows fills it with the system's own dark or light: it stays see-through for that moment.
    if (platform === 'win32' && first && selected.webContents.capturePage) {
      selected.setOpacity(0);
      void picture(selected).then(() => { if (!selected.isDestroyed()) selected.setOpacity(1); });
    }
    window.show(); window.focus();
  }
  async function open() {
    if (!window || window.isDestroyed()) {
      const settings = getSettings();
      const width = 1180, height = 820, minWidth = 820, minHeight = 600;
      const created = new BrowserWindow({ width, height, minWidth, minHeight, useContentSize: true,
        title: t('数据看板'), backgroundColor: backgroundColor ? backgroundColor() : settings.theme === 'light' ? '#f3f5f7' : '#101010',
        ...(platform === 'darwin' ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 12 } } : { frame: false }),
        show: false, icon: path.join(root, 'assets/icon.png'),
        webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, nodeIntegrationInSubFrames: false,
          contextIsolation: true, sandbox: true, spellcheck: false, backgroundThrottling: false } });
      if (platform === 'win32') {
        // Windows rounds native minimum constraints at fractional DPI; measure the clamp while hidden.
        created.setContentSize(1, 1);
        const content = created.getContentSize(), minimum = created.getMinimumSize();
        // Some platforms accept 1x1: calibrate only a clamp near the requested content minimum.
        if (Math.abs(minWidth - content[0]) <= 4 && Math.abs(minHeight - content[1]) <= 4) {
          created.setMinimumSize(minimum[0] + minWidth - content[0], minimum[1] + minHeight - content[1]);
        }
        created.setContentSize(width, height);
      }
      window = created; shown = false; lastAppearance = '';
      const contents = created.webContents;
      contents.setZoomMode('isolated');
      for (const event of ['will-navigate', 'will-frame-navigate', 'will-attach-webview']) contents.on(event, event => event.preventDefault());
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      // A navigation drops a zoom set before it, so it is set as the page arrives, well before its content, and again with the page's listeners in.
      for (const event of ['did-navigate', 'did-finish-load']) contents.on(event, () => { if (window === created) sync(true); });
      contents.on('zoom-changed', () => sync(true));
      for (const event of ['hide', 'minimize']) created.on(event, () => { if (!created.isDestroyed()) contents.setBackgroundThrottling?.(true); });
      for (const event of ['show', 'restore']) created.on(event, () => {
        if (created.isDestroyed()) return;
        contents.setBackgroundThrottling?.(false); onSeen();
      });
      created.once('closed', () => {
        if (window !== created) return;
        window = null; loading = null; lastAppearance = ''; onClosed();
      });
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
    // The load can end before the first paint, most of all right after the app starts: the window then waits until its page has a frame to show.
    if (platform === 'win32' && !shown && selected.webContents.capturePage) await picture(selected);
    // A window already shown is left where it is: the owner may have moved on while its content loaded.
    if (!shown && selected === window && !selected.isDestroyed()) show();
  }
  // Whether the owner can see the window: news for a hidden one waits for onSeen.
  const seen = () => !!window && !window.isDestroyed() && !window.isMinimized() && window.isVisible?.() !== false;
  return { open, sync, appearance, seen, getWindow: () => window, url };
}

module.exports = { createDashboardWindow };
