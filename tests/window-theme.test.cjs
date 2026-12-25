const { createMainWindow, openMainWindow } = require('../electron/app/window-startup.cjs');
const { createWindowHost } = require('../electron/app/window-host.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { createDashboardWindow } = require('../electron/features/dashboard/window.cjs');
const { createLabWindow } = require('../electron/features/lab/window.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { minWidth, minHeight } = require('../electron/window-zoom.json');

class FakeBrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options; this.backgrounds = []; this.appDetails = null;
    this.webContents = Object.assign(new EventEmitter(), {
      zoom: 1, setZoomMode() {}, setZoomFactor(value) { this.zoom = value; }, getZoomFactor() { return this.zoom; },
      setWindowOpenHandler() {}, send() {},
    });
  }
  isDestroyed() { return !!this.destroyed; }
  isMinimized() { return false; }
  show() {} focus() {} close() { this.destroyed = true; this.emit('closed'); }
  getContentSize() { return [this.options.width, this.options.height]; }
  getMinimumSize() { return [this.options.minWidth, this.options.minHeight]; }
  setContentSize() {} setMinimumSize() {}
  setBackgroundColor(color) { this.backgrounds.push(color); }
  setAppDetails(details) { this.appDetails = details; }
  async loadURL() { this.webContents.emit('did-finish-load'); }
}

function fixture(t, settings = {}, { platform = 'win32', root, open = false, extra = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-window-theme-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'workspace.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, projects: [], settings }));
  const noop = () => {};
  const context = {
    store: new WorkspaceStore(file), minWidth, minHeight, path, root: root || directory, __dirname: directory, integrationDir: directory,
    app: { isPackaged: false, getVersion: () => '1.0.0' }, appUserModelId: 'agentrix.test', relaunchDisplayName: 'Agentrix',
    t: text => text, process: { platform, execPath: 'electron', env: { AGENTRIX_DATA_DIR: directory } },
    nativeTheme: { shouldUseDarkColors: false, themeSource: 'system' }, macTitlebar: null, registerMacTitlebar: () => null,
    windowZoom: null, registerWindowZoom: () => ({ percent: 100 }), createDashboard: () => null, createLab: () => null,
    registerWindowContents: noop, registerWindowLifecycle: noop, screen: {}, ipcMain: {}, devUrl: null, dashboard: {},
    Menu: {}, clipboard: {}, previewResources: {}, pictureFrom: noop, requestQuit: noop, report: assert.fail,
    updateIndicators: noop, showRendererFailure: noop, send: noop, broadcast: noop, sessions: new Map(),
    readingHistory: { summary: () => null }, startupErrors: new Map(), restorePlans: new Map(),
    getBranch: () => '', localShell: () => ({ kind: 'bash', zsh: false }), dispatchedOnly: () => null,
    BrowserWindow: FakeBrowserWindow, ...extra,
  };
  Object.assign(context, createWindowHost(context), createPublicState(context));
  if (open) context.openResult = openMainWindow(context, 'shell.ico');
  else context.window = createMainWindow(context);
  return context;
}

test('the three windows start in #101010 on a light system and macOS sets nativeTheme dark once at start', async t => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const context = fixture(t, { theme: 'light' }, { platform, open: true });
    assert.equal(context.window.options.backgroundColor, '#101010', `${platform}: main window`);
    assert.equal(context.window.options.minWidth, 820);
    assert.equal(context.window.options.minHeight, 560);
    assert.equal(context.nativeTheme.themeSource, platform === 'darwin' ? 'dark' : 'system');
    const created = [];
    const Tracked = class extends FakeBrowserWindow { constructor(options) { super(options); created.push(this); } };
    const dashboard = createDashboardWindow({ BrowserWindow: Tracked, getSettings: () => context.store.settings,
      getMainWindow: () => context.window, t: text => text, platform });
    const lab = createLabWindow({ BrowserWindow: Tracked, getSettings: () => context.store.settings,
      getMainWindow: () => context.window, t: text => text, platform });
    await dashboard.open();
    await lab.open();
    assert.equal(created[0].options.backgroundColor, '#101010', `${platform}: dashboard window`);
    assert.equal(created[1].options.backgroundColor, '#101010', `${platform}: lab window`);
    context.nativeTheme.themeSource = 'changed-in-test';
    context.updateStoreSettings({ theme: 'light', fontSize: 14 });
    assert.equal(Object.hasOwn(context.store.settings, 'theme'), false);
    assert.equal(context.store.settings.fontSize, 14);
    assert.deepEqual(context.window.backgrounds, []);
    assert.equal(context.nativeTheme.themeSource, 'changed-in-test', 'updates never rewrite nativeTheme');
    created[0].close(); created[1].close();
  }
});

test('saved legacy desktop-glass settings produce the exact same solid window options as clean settings', t => {
  const root = path.join(os.tmpdir(), 'agentrix-shared-root');
  for (const platform of ['win32', 'darwin', 'linux']) {
    const extra = {
      desktopGlassBackend: platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows-compat' : null,
      desktopGlassOptions: () => assert.fail('desktop glass options must not be used'),
      applyDesktopGlass: () => assert.fail('desktop glass backdrop must not be applied'),
    };
    const legacy = fixture(t, { theme: 'light', surface: 'glass', glassBackground: 'desktop', glassTransparency: 60 }, { platform, root, open: true, extra });
    const plain = fixture(t, {}, { platform, root, open: true });
    assert.equal(legacy.openResult, undefined);
    assert.deepEqual(legacy.window.options, plain.window.options);
    assert.equal(legacy.window.options.backgroundColor, '#101010');
    assert.equal(legacy.window.options.transparent, undefined);
    assert.equal(legacy.window.options.backgroundMaterial, undefined);
    assert.equal(legacy.window.options.vibrancy, undefined);
    assert.equal(Object.hasOwn(legacy.publicState(), 'desktopGlass'), false);
    assert.deepEqual(legacy.store.warnings, []);
    legacy.updateStoreSettings({ theme: 'light' });
    assert.deepEqual(legacy.window.backgrounds, []);
  }
});
