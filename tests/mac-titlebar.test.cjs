const { openMainWindow } = require('../electron/app/window-startup.cjs');
const { createWindowHost } = require('../electron/app/window-host.cjs');
const { createPublicState } = require('../electron/app/public-state.cjs');
const { loadPreload } = require('./helpers/load-with-stubs.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');

// A main window opened as main opens it, with the zoom given; placed holds each place its buttons were moved to.
function opened(platform, percent) {
  const placed = [], noop = () => {}, zoom = { percent, update() { zoom.percent = host.store.settings.uiZoom; } };
  let zoomChanged, destroyed = false;
  class BrowserWindow {
    constructor(options) { this.at = options.trafficLightPosition; }
    isDestroyed() { return destroyed; }
    getWindowButtonPosition() { return this.at; }
    setWindowButtonPosition(at) { this.at = at; placed.push(at); }
    setAppDetails() {}
  }
  const broadcasts = [], host = {
    store: { settings: { language: 'zh', uiZoom: percent }, updateSettings(patch) { Object.assign(this.settings, patch); } },
    BrowserWindow, process: { platform, execPath: 'electron' }, app: {}, root, t: text => text, sessions: new Map(),
    nativeTheme: {}, windowBackgroundColor: () => '#101010', applyNativeTheme: noop, createDashboard: () => null, broadcast: () => broadcasts.push(zoom.percent),
    registerWindowZoom: ({ broadcast }) => { zoomChanged = broadcast; return zoom; }, registerWindowContents: noop, registerWindowLifecycle: noop,
  };
  openMainWindow(host, 'shell.ico');
  return { host, placed, broadcasts, rezoom: value => { zoom.percent = value; zoomChanged(); }, destroy: () => { destroyed = true; } };
}

test('the macOS window buttons stand on the middle line of the 40px title bar at every zoom, moved only when it changes', () => {
  const f = opened('darwin', 100);
  assert.deepEqual(f.placed, [{ x: 16, y: 13 }], 'a 40pt bar: 13 + 14 + 13');
  f.rezoom(100);
  assert.equal(f.placed.length, 1, 'the same zoom moves nothing');
  f.rezoom(80);
  assert.deepEqual(f.placed.at(-1), { x: 16, y: 9 }, 'another display, a 32pt bar');
  assert.deepEqual(f.broadcasts, [100, 80], 'the page still hears of each zoom');
  createWindowHost(f.host).updateStoreSettings({ uiZoom: 125 });
  assert.deepEqual(f.placed.at(-1), { x: 16, y: 18 }, 'the zoom chosen in Settings');
  f.destroy(); f.rezoom(90);
  assert.equal(f.placed.length, 3, 'a closed window is left alone');
});

test('Windows and Linux have no window buttons to place', () => {
  for (const platform of ['win32', 'linux']) {
    const f = opened(platform, 100);
    f.rezoom(80); createWindowHost(f.host).updateStoreSettings({ uiZoom: 125 });
    assert.deepEqual(f.placed, [], platform);
  }
});

test('the page draws the way through the projects itself: neither the state nor the bridge knows native title-bar buttons', () => {
  const state = createPublicState({ store: { projects: [], settings: {} }, process: { platform: 'darwin', env: {} },
    localShell: () => ({ kind: 'zsh' }), app: { getVersion: () => 'fixture' } }).publicState();
  assert.equal('nativeTitlebar' in state, false);
  let bridge;
  loadPreload('electron/preload.cjs', { ipcRenderer: { on() {}, send() {} }, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } } });
  assert.deepEqual(Object.keys(bridge).filter(name => /titlebar/i.test(name)), []);
});

test('no package takes files of a native add-on of ours, and node-pty stays unpacked', () => {
  const { getFileMatchers } = require('app-builder-lib/out/fileMatcher.js');
  const { build, scripts } = require('../package.json');
  assert.equal(build.npmRebuild, false);
  assert.deepEqual(Object.entries(scripts).filter(([, command]) => command.includes('titlebar')), []);
  for (const [name, platform] of [['mac', 'darwin'], ['win', 'win32'], ['linux', 'linux']]) {
    const options = { defaultSrc: root, globalOutDir: path.join(root, 'release'), customBuildOptions: build[name],
      macroExpander: value => value.replaceAll('${platform}', platform).replaceAll('${arch}', 'arm64') };
    const includes = (kind, file) => getFileMatchers(build, kind, path.join(root, 'release/app'), options)
      .some(matcher => matcher.createFilter()(path.join(root, file), { isDirectory: () => false }));
    assert.equal(includes('files', 'native/any.node'), false, name);
    assert.equal(includes('asarUnpack', `node_modules/node-pty/prebuilds/${platform}-arm64/pty.node`), true, name);
  }
});
