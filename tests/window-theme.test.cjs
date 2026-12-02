const { createMainWindow, openMainWindow } = require('../electron/app/window-startup.cjs');
const { createWindowHost } = require('../electron/app/window-host.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkspaceStore } = require('../electron/state.cjs');
const { minWidth, minHeight } = require('../electron/window-zoom.json');

class FakeBrowserWindow {
  constructor(options) { this.options = options; this.backgrounds = []; this.appDetails = null; }
  isDestroyed() { return !!this.destroyed; }
  setBackgroundColor(color) { this.backgrounds.push(color); }
  setAppDetails(details) { this.appDetails = details; }
}

function fixture(t, settings, { platform = 'win32', root, open = false, extra = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrix-window-theme-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'workspace.json');
  const saved = typeof settings === 'string' ? { theme: settings } : settings;
  fs.writeFileSync(file, JSON.stringify({ version: 2, projects: [], settings: saved }));
  const noop = () => {};
  const context = {
    store: new WorkspaceStore(file), minWidth, minHeight, path, root: root || directory, __dirname: directory, integrationDir: directory,
    app: { isPackaged: false, getVersion: () => '1.0.0' }, appUserModelId: 'agentrix.test', relaunchDisplayName: 'Agentrix',
    t: text => text, process: { platform, execPath: 'electron', env: { AGENTRIX_DATA_DIR: directory } },
    nativeTheme: { shouldUseDarkColors: true, themeSource: 'system' }, macTitlebar: null, registerMacTitlebar: () => null,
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

test('window construction uses the saved theme and live updates use sanitized settings', t => {
  for (const [theme, background] of [['mono', '#181818'], ['light', '#f8f9fb']]) {
    const context = fixture(t, theme);
    assert.equal(context.window.options.backgroundColor, background);
    assert.equal(context.window.options.minWidth, 820);
    assert.equal(context.window.options.minHeight, 560);
    context.updateStoreSettings({ theme: 'light' });
    assert.deepEqual(context.window.backgrounds, theme === 'light' ? [] : ['#f8f9fb']);
    context.updateStoreSettings({ fontSize: 14 });
    context.updateStoreSettings({ theme: 'mono' });
    assert.equal(context.window.backgrounds.at(-1), '#181818');
    context.updateStoreSettings({ theme: 'retired' });
    assert.equal(context.store.settings.theme, 'mono');
    assert.equal(context.window.backgrounds.length, theme === 'light' ? 1 : 2);
    context.window.destroyed = true;
    context.updateStoreSettings({ theme: 'light' });
    assert.equal(context.window.backgrounds.at(-1), '#181818');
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
    for (const [theme, background, nextTheme, nextBackground] of [['mono', '#181818', 'light', '#f8f9fb'], ['light', '#f8f9fb', 'mono', '#181818']]) {
      const legacy = fixture(t, { theme, surface: 'glass', glassBackground: 'desktop', glassTransparency: 60 }, { platform, root, open: true, extra });
      const plain = fixture(t, { theme }, { platform, root, open: true });
      assert.equal(legacy.openResult, undefined);
      assert.deepEqual(legacy.window.options, plain.window.options);
      assert.equal(legacy.window.options.backgroundColor, background);
      assert.equal(legacy.window.options.transparent, undefined);
      assert.equal(legacy.window.options.backgroundMaterial, undefined);
      assert.equal(legacy.window.options.vibrancy, undefined);
      assert.equal(Object.hasOwn(legacy.publicState(), 'desktopGlass'), false);
      assert.deepEqual(legacy.store.warnings, []);
      legacy.updateStoreSettings({ theme: nextTheme });
      assert.deepEqual(legacy.window.backgrounds, [nextBackground]);
    }
  }
});

test('the first launch reads the system theme, treating an unreadable one as light, before macOS overrides it', t => {
  const context = fixture(t, 'mono');
  const read = nativeTheme => { context.nativeTheme = nativeTheme; return context.systemTheme(); };
  assert.equal(read({ shouldUseDarkColors: true }), 'dark');
  assert.equal(read({ shouldUseDarkColors: false }), 'light');
  assert.equal(read({}), 'light');
  assert.equal(read({ get shouldUseDarkColors() { throw new Error('No appearance'); } }), 'light');
});
