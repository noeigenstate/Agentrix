const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CancellationToken } = require('builder-util-runtime');
const { loadWithStubs } = require('./helpers/load-with-stubs.cjs');
const { createCloseGuards } = require('../electron/app/terminal-lifecycle.cjs');
const { registerQuit } = require('../electron/app/process-lifecycle.cjs');
const { registerWindowLifecycle } = require('../electron/app/window-events.cjs');
const { openMainWindow, startFailed } = require('../electron/app/window-startup.cjs');
const { registerUpdatesIpc } = require('../electron/features/updates/ipc.cjs');
const realUpdates = require('../electron/updates.cjs');

// Waits for what the step brings about; the checks after it say what is missing when it never comes.
const until = async done => { for (let turn = 0; turn < 500 && !done(); turn++) await new Promise(resolve => setTimeout(resolve, 1)); };
const translate = (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, name) => values[name]);

// As in Electron, a closed window's contents cannot be read any more, not even by its own 'closed' listeners.
const contentsUntilClosed = (window, contents, closed) => Object.defineProperty(window, 'webContents', {
  get() { if (closed()) throw new TypeError('Object has been destroyed'); return contents; },
});

// Simulates an Electron app + BrowserWindow lifecycle:
// - window.close() emits 'close'; if not prevented, runs beforeunload -> either 'will-prevent-unload' or destroys and emits 'closed'.
// - app.quit() emits 'before-quit'; if not prevented, tries closing the open window (as Electron does) before exiting.
function electronFixture({ platform = 'win32', closeToTray = false, preventUnload = false, ending = null } = {}) {
  let blockUnload = preventUnload;
  let destroyed = false;
  let exited = 0;
  const dialogs = [];
  let dialogResponse = 1;
  const disposed = [];
  const sessions = new Map([['p1', { id: 'p1', projectId: 'p1', status: 'shell' }]]);
  const app = Object.assign(new EventEmitter(), {
    quit() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit('before-quit', event);
      if (event.defaultPrevented) return;
      if (!destroyed) {
        window.close();
        if (!destroyed) return;
      }
      exited++;
    },
  });
  const webContents = Object.assign(new EventEmitter(), {
    setBackgroundThrottling() {},
  });
  const window = Object.assign(contentsUntilClosed(new EventEmitter(), webContents, () => destroyed), {
    isDestroyed: () => destroyed,
    isFullScreen: () => false,
    flashFrame() {},
    hide() {},
    show() {},
    close() {
      if (destroyed) return;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      window.emit('close', event);
      if (event.defaultPrevented) return;
      if (blockUnload) {
        webContents.emit('will-prevent-unload', { preventDefault() {} });
        return;
      }
      destroyed = true;
      window.emit('closed');
    },
  });
  const dialog = {
    async showMessageBox(_win, options) {
      dialogs.push(options);
      return { response: dialogResponse };
    },
  };
  const host = {
    app, platform, window, sessions, quitting: false, quitTimeout: 5000,
    showWindow() {}, report(error) { throw error; },
    disposeDispatchInbox() {}, cleanupAskpass() {},
    dashboard: { waitForQuit() {} },
    projectAccounts: { close() {} }, codexAccounts: { dispose() {} }, claudeAccounts: { dispose() {} },
    disposeTerminal(id) { disposed.push(id); sessions.delete(id); },
  };
  const guards = createCloseGuards({
    app, dialog, getWindow: () => window, sessions, findProject: () => ({ id: 'p1', name: 'Demo' }),
    allowEditorClose: async () => true, t: translate, setQuitting: value => { host.quitting = value; }, ending,
  });
  host.requestQuit = guards.requestQuit;
  const handles = new Map();
  let updateInstalls = 0;
  host.updatesIpc = registerUpdatesIpc({
    handle: (name, fn) => handles.set(name, fn),
    updateManager: {
      getState: () => ({ status: 'ready' }),
      assertCanInstall() {},
      install(prepare) { updateInstalls++; prepare(); app.quit(); },
    },
    updateSettings() {}, openExternal() {}, getWindow: () => window, dialog, t: translate,
    allowEditorClose: async () => true, liveTerminalCount: guards.liveTerminalCount, endingNotes: guards.endingNotes,
    runningWork: () => [], setQuitting: value => { host.quitting = value; },
  });
  registerWindowLifecycle({
    window, getSettings: () => ({ closeToTray }), isQuitting: () => host.quitting, hasTray: () => true,
    requestQuit: guards.requestQuit, report: host.report, send() {}, updateIndicators() {}, clearAttention() {},
    showRendererFailure() {}, onPreventUnload: () => { host.quitting = false; host.updatesIpc?.cancelInstall?.(); },
    platform,
  });
  registerQuit(host);
  return {
    app, window, host, sessions, dialogs, disposed,
    installUpdate: () => handles.get('updates:install')(),
    setPreventUnload: value => { blockUnload = value; },
    setDialogResponse: value => { dialogResponse = value; },
    get exited() { return exited; },
    get updateInstalls() { return updateInstalls; },
  };
}

test('a page that stops loading because the app is quitting is no failed start: no error box holds the quit back', () => {
  const calls = [], fail = quitting => startFailed({ quitting, leave: () => calls.push('leave'), t: text => text,
    dialog: { showErrorBox: title => calls.push(title) }, app: { exit: code => calls.push(code) } }, new Error('ERR_FAILED (-2)'));
  fail(true); assert.deepEqual(calls, []);
  fail(false); assert.deepEqual(calls, ['leave', 'Kapelo 无法启动', 1]);
});

test('typing after confirming quit stops unload, preserves running terminals, and prompts again on the next window close', async () => {
  const f = electronFixture({ preventUnload: true });
  const firstQuit = f.host.requestQuit();
  assert.equal(await firstQuit, false, 'quit stopped when beforeunload prevented unload');
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.window.isDestroyed(), false);
  assert.equal(f.host.quitting, false, 'quitting flag is reset after will-prevent-unload');
  assert.deepEqual(f.disposed, [], 'running terminals are not torn down when beforeunload stops quit');
  assert.equal(f.sessions.size, 1);
  assert.equal(f.exited, 0);

  // User saves and closes the window again, then chooses "继续运行" on the terminal prompt.
  f.setPreventUnload(false);
  f.setDialogResponse(0);
  f.window.close();
  await until(() => f.dialogs.length === 2 && !f.host.quitting);
  assert.equal(f.dialogs.length, 2, 'next window close must still ask about running terminals');
  assert.equal(f.window.isDestroyed(), false);
  assert.equal(f.host.quitting, false);
  assert.equal(f.sessions.size, 1);

  // Confirming quit with no new edits closes the window, drains terminals, and exits.
  f.setDialogResponse(1);
  f.window.close();
  await until(() => f.exited === 1);
  assert.equal(f.dialogs.length, 3);
  assert.equal(f.window.isDestroyed(), true);
  assert.deepEqual(f.disposed, ['p1']);
  assert.equal(f.exited, 1);
});

test('beforeunload blocking an update install resets quitting and installing state without killing terminals', async () => {
  const f = electronFixture({ preventUnload: true });
  assert.equal(await f.installUpdate(), true);
  await until(() => !f.host.quitting);
  assert.equal(f.window.isDestroyed(), false);
  assert.equal(f.host.quitting, false, 'quitting resets after prevented update unload');
  assert.deepEqual(f.disposed, [], 'terminals stay alive when update quit is prevented');
  assert.equal(f.exited, 0);

  // Closing the window now still asks about running terminals.
  f.setDialogResponse(0);
  f.window.close();
  await until(() => f.dialogs.length === 2 && !f.host.quitting);
  assert.equal(f.dialogs.length, 2);
  assert.equal(f.window.isDestroyed(), false);

  // Saving and clicking install update again is no longer stuck behind installingUpdate=true.
  f.setPreventUnload(false);
  f.setDialogResponse(1);
  assert.equal(await f.installUpdate(), true);
  await until(() => f.exited === 1);
  assert.equal(f.updateInstalls, 2);
  assert.equal(f.window.isDestroyed(), true);
  assert.deepEqual(f.disposed, ['p1']);
  assert.equal(f.exited, 1);
});

test('quitting names the windowed programs, roles and CLI install it ends, and asks nothing when there are none', async () => {
  const program = (name, more) => ({ pid: 7, startedAt: 1, name, hasWindow: false, installing: false, ...more });
  let programs = [program('node.exe')], installing = false, roles = 0;
  const f = electronFixture({ ending: { list: async () => programs, installing: () => installing, roles: () => roles } });
  f.setDialogResponse(0);
  programs = [program('notepad.exe', { hasWindow: true }), program('notepad.exe', { hasWindow: true }), program('', { hasWindow: true }), program('node.exe')];
  for (const ask of [f.host.requestQuit, f.installUpdate]) {
    assert.equal(await ask(), false);
    assert.match(f.dialogs.at(-1).message, /1 个终端/);
    assert.match(f.dialogs.at(-1).detail, /：notepad、PID 7。/);
  }
  f.sessions.clear();
  for (const [set, detail] of [[() => {}, /notepad/], [() => { programs = [program('node.exe', { installing: true })]; }, /正在安装或更新/],
    [() => { programs = []; installing = true; }, /正在安装或更新/]]) {
    set();
    for (const ask of [f.host.requestQuit, f.installUpdate]) {
      const before = f.dialogs.length;
      assert.equal(await ask(), false);
      assert.equal(f.dialogs.length, before + 1);
      assert.match(f.dialogs.at(-1).detail, detail);
      assert.doesNotMatch(f.dialogs.at(-1).message, /0 个终端/);
    }
  }
  installing = false; roles = 2;
  assert.equal(await f.host.requestQuit(), false);
  assert.match(f.dialogs.at(-1).detail, /2 个角色正在做任务/);
  roles = 0;
  const asked = f.dialogs.length;
  assert.equal(await f.host.requestQuit(), true);
  await until(() => f.exited === 1);
  assert.deepEqual([f.dialogs.length, f.exited], [asked, 1]);
});

test('macOS Dock quit prevented by beforeunload keeps terminals alive and prompts again on the next Dock quit', async () => {
  const f = electronFixture({ platform: 'darwin', preventUnload: true });
  f.app.quit();
  await until(() => f.dialogs.length === 1 && !f.host.quitting);
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.host.quitting, false);
  assert.deepEqual(f.disposed, []);
  assert.equal(f.exited, 0);

  f.setPreventUnload(false);
  f.setDialogResponse(0);
  f.app.quit();
  await until(() => f.dialogs.length === 2 && !f.host.quitting);
  assert.equal(f.dialogs.length, 2, 'next Dock quit still asks about running terminals');
  assert.equal(f.window.isDestroyed(), false);
  assert.equal(f.host.quitting, false);
});

function mainStubs(env) {
  const noop = () => {}, asyncNoop = async () => {}, empty = () => ({});
  return {
    electron: env.electron, 'node-pty': {}, 'electron-updater': { autoUpdater: env.updater },
    './updates.cjs': { ...realUpdates, isInstalledBuild: () => true },
    './app/platform-startup.cjs': {
      configureApplication: () => ({ installed: true, appUserModelId: 't', relaunchDisplayName: 'T', voiceDirectory: env.dir, initializeDevProfile: noop }),
      prepareWindowIcon: () => '', prepareShellIntegration: () => ({ startup: null, ready: Promise.resolve() }),
    },
    './app/window-startup.cjs': {
      openMainWindow: (h, icon) => { env.windowStartup = h; return openMainWindow(h, icon); },
      startFailed: (_host, error) => env.ready.reject(error), loadMainWindow: asyncNoop, registerLaunchRequests: () => ({ openInitial: noop, takeLaunchProject: () => null }),
    },
    './app/process-lifecycle.cjs': {
      createProcessJob: () => ({ attach: () => false }),
      registerQuit: h => { env.quitHost = h; return registerQuit(h); },
      cleanStaleRuntimeFolders: noop, startNativeWithWarnings: asyncNoop,
    },
    './app/window-events.cjs': { registerWindowContents: options => { env.contents = options; }, registerWindowLifecycle, setShortcutRecording: noop },
    './app/terminal-lifecycle.cjs': {
      createAbnormalExit: () => ({ enabled: false, ended: false, closedAt: null, notice: null, leave: noop, watch: asyncNoop }), REOPENED_FLAG: '--reopened',
      createCloseGuards, createStartupRestores: () => ({ pending: () => null }), restoreTerminals: () => env.ready.resolve(),
      createTerminalLifecycle: () => ({ firstLooksSettled: asyncNoop, remoteFor: noop, localShell: noop, restoreTerminal: noop, startTerminal: noop, disposeTerminal: noop }),
    },
    './features/agents/usage-host.cjs': {
      createCodexServices: () => ({ codexLocator: { peek: () => null }, codexExecutable: () => null, codexAccounts: { dispose: noop }, projectAccounts: { close: noop } }),
      createClaudeAccountService: () => ({ dispose: noop }),
      createCliChecks: () => ({ inspectClaude: noop, checkClaude: asyncNoop, checkCodex: asyncNoop, checkManualInstalls: asyncNoop }),
      createModelProbes: empty,
    },
    './app/room-history.cjs': { createRoomHistory: () => ({ recoverClosed: asyncNoop, flush: noop }), isWorkspaceLoaded: () => true },
    './app/room-host.cjs': { createRoomHost: () => ({ setOwnerDecisionObserver: noop, dispose: noop }) },
    './features/memory/ipc.cjs': {
      createMainMemory: () => ({ sync: noop, flush: noop, openProjectMemory: async () => null, releaseProject: noop, recordGrade: noop }),
      registerMemoryIpc: noop,
    },
    './features/dashboard/records.cjs': { DashboardRecords: class { waitForQuit() {} }, quotaScope: () => null },
    './features/dashboard/index.cjs': { createDashboard: () => ({ sync: noop, dispose: noop, waitForQuit: noop }) },
    './app/protocols.cjs': { registerAppSchemes: noop, registerAppProtocols: noop },
    './app/window-zoom.cjs': { registerWindowZoom: () => ({ percent: 100, update: noop }) },
    './app/images.cjs': {
      createImageTools: () => ({ thumbnail: noop, small: noop, pictureOf: noop, thumbnailProjectImage: noop, pictureFrom: noop, roomPreview: noop }),
      registerImageIpc: noop,
    },
    './app/project-previews.cjs': {
      createProjectPreviews: () => ({ generatedPreview: noop, projectImageCandidates: () => [] }),
      autoProjectImages: () => ({ enqueue: noop }),
    },
    './features/files/capture-page.cjs': { createPageCapture: () => async () => null },
    './features/files/file-cards.cjs': { createFileCards: () => async () => null, documentText: () => '' },
    './features/generated-images/generated-images.cjs': { createGeneratedImages: empty, remoteImage: async () => null },
    './system-proxy.cjs': { adoptSystemProxy: asyncNoop, sessionProxy: () => null },
    './features/routing/store.cjs': { RoutingStore: class { syncWatchers() {} close() {} modelCatalog = { refresh: asyncNoop }; }, probeCodex: noop, probeClaude: noop },
    './voice.cjs': { VoiceManager: class { close() {} prepare = asyncNoop; } },
    './file-operations.cjs': { FileOperations: class { cancel() {} cleanupCache() {} } },
    './events.cjs': { createEventServer: async () => ({ close: noop }) },
    './ssh-auth.cjs': { SSHAuthServer: class { async start() { return { close: noop }; } } },
    './features/updates/cli-updates.cjs': { createCliUpdates: () => ({ start: noop, dispose: noop }), registerCliUpdatesIpc: noop },
    './agents.cjs': { AgentsManager: class { getState() { return {}; } }, claudeState: noop, codexState: noop, onPath: noop },
    './features/claude-runtime/locator.cjs': { createLocator: () => ({ peek: () => null }) },
    './features/claude-runtime/path-env.cjs': { createStoredPathReader: () => () => null },
    './features/git/runtime.cjs': { createGitRuntime: () => ({ setBranch: noop, captureBranch: noop, getBranch: noop, forgetBranch: noop, remoteBranch: noop }) },
    './features/ssh/runtime.cjs': { createSshRuntime: () => ({ prepareAskpass: noop, cleanupAskpass: noop }) },
    './features/ci-watch/index.cjs': { createCiWatch: () => ({ dispose: noop, cancelProject: noop }) },
    './features/role-waits/index.cjs': { createRoleWaits: () => ({ dispose: noop }) },
    './features/native-session/member-availability.cjs': {
      createMemberAvailability: () => ({ observeWindowMessage: noop, presence: empty }), withMemberPresence: value => value,
    },
    './app/project-handoff.cjs': {
      createProjectHandoff: () => ({ handoffFile: noop, scrubProjectSkills: noop, refreshHandoff: noop, recordMemoryRound: noop,
        prepareHandoff: noop, reserveLeadHandoff: noop, removeLeadHandoffs: noop, sweepLeadHandoffs: noop }),
    },
    './app/run-facts.cjs': { createRunFacts: () => ({ workerSessions: () => [], readUsedSeats: () => [] }) },
    './features/routing/ipc.cjs': { registerRoutingIpc: noop }, './features/agents/ipc.cjs': { registerAgentsIpc: noop },
    './features/ssh/ipc.cjs': { registerSshIpc: noop }, './features/files/ipc.cjs': { registerFilesIpc: () => ({ setProgress: noop }) },
    './features/git/ipc.cjs': { registerGitIpc: noop }, './features/voice/ipc.cjs': { registerVoiceIpc: empty },
    './features/terminal/ipc.cjs': { registerTerminalIpc: noop, detachTerminalViews: noop }, './features/terminal/native-ipc.cjs': { registerNativeIpc: noop },
    './shared/clipboard-ipc.cjs': { registerClipboardIpc: noop }, './app/window-ipc.cjs': { registerWindowIpc: noop }, './features/workspace/ipc.cjs': { registerWorkspaceIpc: noop },
  };
}

async function mainWiringFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agx-main-quit-'));
  const previousDataDir = process.env.AGENTRIX_DATA_DIR;
  process.env.AGENTRIX_DATA_DIR = dir;
  t.after(() => {
    if (previousDataDir === undefined) delete process.env.AGENTRIX_DATA_DIR;
    else process.env.AGENTRIX_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const installer = path.join(dir, 'setup.exe');
  fs.writeFileSync(installer, 'x');
  let blockUnload = true, preventClose = false, destroyed = false, exited = 0, installs = 0, win;
  const handlers = new Map(), ready = Promise.withResolvers();
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false, name: 'Agentrix', getVersion: () => '1.0.0', getPath: () => dir,
    requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    exit(code) { throw new Error(`unexpected app.exit(${code})`); },
    quit() {
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      app.emit('before-quit', event);
      if (event.defaultPrevented) return;
      if (!destroyed) { win.close(); if (!destroyed) return; }
      exited++;
    },
  });
  class FakeWindow extends EventEmitter {
    constructor() {
      super();
      contentsUntilClosed(this, Object.assign(new EventEmitter(), {
        mainFrame: { url: 'agentrix://app/index.html' },
        setBackgroundThrottling() {}, setWindowOpenHandler() {},
        // The page's part of an install: its cover stands.
        send(name, state) {
          if (name !== 'updates:changed' || !state.restarting) return;
          env.keysHeld = env.contents.isRestarting();
          queueMicrotask(() => handlers.get('updates:restart-cover')({ sender: win.webContents, senderFrame: win.webContents.mainFrame }));
        },
      }), () => destroyed);
      win = this;
    }
    isDestroyed() { return destroyed; } isFullScreen() { return false; } isMinimized() { return false; } isFocused() { return true; }
    setAppDetails() {} setTitle() {} flashFrame() {} show() {} hide() {} focus() {} getWindowButtonPosition() { return null; } setWindowButtonPosition() {}
    close() {
      if (destroyed) return;
      const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      if (preventClose) event.preventDefault();
      this.emit('close', event);
      if (event.defaultPrevented) return;
      if (blockUnload) { this.webContents.emit('will-prevent-unload', { preventDefault() {} }); return; }
      destroyed = true; this.emit('closed');
    }
  }
  const updater = Object.assign(new EventEmitter(), {
    installerPath: installer,
    checkForUpdates: async () => ({ isUpdateAvailable: true, updateInfo: { version: '1.1.0' }, cancellationToken: new CancellationToken() }),
    downloadUpdate: async () => { updater.emit('update-downloaded', { version: '1.1.0', downloadedFile: installer }); return []; },
    quitAndInstall() { installs++; app.quit(); },
  });
  const electron = {
    app, BrowserWindow: FakeWindow, ipcMain: { handle: (name, fn) => handlers.set(name, fn), on() {} },
    dialog: { showMessageBox: async () => ({ response: 1 }), showErrorBox(title, body) { throw new Error(`${title}: ${body}`); } },
    Tray: class {}, Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) }, nativeImage: { createFromPath: () => ({}) },
    clipboard: {}, shell: { openExternal: async () => {} }, screen: {}, protocol: { registerSchemesAsPrivileged() {} },
    session: { defaultSession: {} }, net: { fetch: async () => ({ ok: false }) }, nativeTheme: {},
  };
  const env = { dir, electron, updater, ready, windowStartup: null, quitHost: null };
  const stubs = mainStubs(env);
  loadWithStubs(require.resolve('../electron/main.cjs'), (name, load) => stubs[name] ?? load(name));
  await ready.promise;
  t.after(() => { env.quitHost?.clearTimers?.(); env.quitHost?.updateManager?.dispose?.(); });
  const ipcEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const invoke = (name, ...args) => handlers.get(name)(ipcEvent, ...args);
  await invoke('updates:check');
  assert.equal((await invoke('updates:state')).value.status, 'ready');
  return {
    env, updater, win, invoke,
    setBlockUnload: v => { blockUnload = v; }, setPreventClose: v => { preventClose = v; },
    get exited() { return exited; }, get installs() { return installs; },
  };
}

test('main.cjs wiring resets quitting, updatesIpc and UpdateManager.installing after vetoed update install', async t => {
  const f = await mainWiringFixture(t);
  // 1) beforeunload vetoes the update install: both windowStartup and registerQuit cancel installation and reset quitting.
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  assert.equal(f.env.keysHeld, true, 'the window leaves the edit keys to the cover');
  await until(() => !f.env.quitHost.quitting);
  assert.equal(f.env.quitHost.quitting, false);
  assert.equal(f.env.quitHost.updateManager.installing, false, 'UpdateManager.installing resets on veto');
  f.updater.emit('error', new Error('late unrelated error'));
  assert.equal((await f.invoke('updates:state')).value.status, 'ready', 'later unrelated error is not reported as install failure');

  // 2) registerQuit resetPendingClose path (close prevented without will-prevent-unload) also cancels install via quitHost.updatesIpc.
  f.setPreventClose(true);
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await until(() => !f.env.quitHost.quitting);
  assert.equal(f.env.quitHost.updateManager.installing, false);
  f.setPreventClose(false);

  // 3) windowStartup.onPreventUnload alone (without registerQuit closing phase) resets both quitting and updatesIpc.
  f.env.quitHost.quitting = true;
  f.win.webContents.emit('will-prevent-unload', { preventDefault() {} });
  assert.equal(f.env.windowStartup.quitting, false, 'windowStartup set quitting updates main quitting flag');
  assert.equal(f.env.quitHost.quitting, false, 'windowStartup set quitting shares main quitting state with registerQuit');
  assert.equal(typeof f.env.windowStartup.updatesIpc?.cancelInstall, 'function', 'windowStartup exposes updatesIpc');

  // 4) Saving draft and clicking install update again succeeds and exits.
  f.setBlockUnload(false);
  assert.deepEqual(await f.invoke('updates:install'), { ok: true, value: true });
  await until(() => f.exited === 1);
  assert.equal(f.installs, 3);
  assert.equal(f.win.isDestroyed(), true);
  assert.equal(f.exited, 1);
});
