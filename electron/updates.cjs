const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
// Use the updater's runtime dependency, which is also present in packaged builds.
const semver = createRequire(require.resolve('electron-updater/package.json'))('semver');

const BETA_AGREEMENT_VERSION = '2026-11-03';
const DEFAULT_INITIAL_DELAY_MS = 20_000;
const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
// While updates install themselves.
const AUTO_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const MISSING_INSTALLER = '更新安装包缺失或无法读取，请点击“检查更新”重新下载。';
const REFUSED_INSTALLER = '更新安装程序被拒绝启动，请检查权限或安全软件后重试。';
const START_FAILED_GENERIC = '无法启动更新安装程序，请重试更新。';
const ERROR_CODE = /^[A-Z0-9_-]+$/i;

function readableInstaller(file) {
  try {
    if (typeof file !== 'string' || !fs.lstatSync(file).isFile()) return false;
    fs.closeSync(fs.openSync(file, 'r'));
    return true;
  } catch { return false; }
}

function installErrorMessage(error, file) {
  if (!readableInstaller(file)) return MISSING_INSTALLER;
  const code = typeof error?.code === 'string' && ERROR_CODE.test(error.code) ? error.code : '';
  if (code === 'EPERM' || code === 'EACCES') return REFUSED_INSTALLER;
  return code ? `无法启动更新安装程序：${code}。请重试更新。` : START_FAILED_GENERIC;
}

const isWindowsUpdater = updater =>
  updater?.constructor?.name === 'NsisUpdater' && typeof updater.spawnLog === 'function' && typeof updater.app?.quit === 'function';

function assertUpdateChannel(channel) {
  if (!['stable', 'beta'].includes(channel)) throw new Error('未知的更新通道。');
}

function isInstalledBuild(isPackaged, executablePath, exists = fs.existsSync) {
  return !!isPackaged && exists(path.join(path.dirname(executablePath), 'Uninstall Agentrix.exe'));
}

// How this copy of the app was distributed, for the update page: a run from source (`npm run dev`), a Windows build with
// the installer's uninstaller beside it (installed, the only one that updates itself), a Windows build without it (the unpacked
// folder or a zip: portable), or a packaged macOS / Linux build.
function distributionOf({ isPackaged, platform, installed }) {
  if (!isPackaged) return 'development';
  if (platform === 'darwin') return 'macos';
  if (platform !== 'win32') return 'linux';
  return installed ? 'installed' : 'portable';
}

class UpdateManager {
  constructor({ updater, version, distribution = 'portable', channel = 'stable', betaAgreement = null, autoUpdate = false, onChange = () => {}, startOutside = null,
    initialDelayMs = DEFAULT_INITIAL_DELAY_MS, intervalMs = DEFAULT_CHECK_INTERVAL_MS }) {
    assertUpdateChannel(channel);
    this.updater = updater;
    this.onChange = onChange;
    this.startOutside = startOutside;
    this.initialDelayMs = initialDelayMs;
    this.calmIntervalMs = intervalMs;
    this.intervalMs = autoUpdate ? AUTO_CHECK_INTERVAL_MS : intervalMs;
    // The version whose automatic install did not work (features/updates/auto-install.cjs).
    this.autoFailedVersion = null;
    this.state = { supported: !!updater, currentVersion: version, distribution, ...this.configure(channel, betaAgreement), status: updater ? 'idle' : 'unavailable', version: null, percent: 0,
      error: null, checkedAt: null, auto: null, restarting: false };
    this.request = null;
    this.pending = Promise.resolve();
    this.revision = 0;
    this.active = null;
    this.installing = false;
    this.installAttempt = null;
    this.appQuitHook = null;
    this.started = false;
    this.disposed = false;
    if (!updater) return;
    // Start background downloads only after accepting the check for the current channel. An old check can outlive a switch.
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.disableWebInstaller = true;
    updater.logger = null;
    updater.on('download-progress', info => {
      if (this.current(this.active) && this.state.status === 'downloading') this.update({ percent: Number.isFinite(info.percent) ? Math.max(0, Math.min(100, Math.round(info.percent))) : 0 });
    });
    updater.on('update-downloaded', info => {
      if (!this.current(this.active) || this.state.status !== 'downloading' || info.version !== this.active.version || !this.allows(info.version)) return;
      this.downloadedFile = info.downloadedFile;
      this.update({ status: 'ready', version: info.version, percent: 100, error: null });
    });
    // Check/download rejections belong to their operation; only installation errors have no promise. Keep this listener through shutdown.
    updater.on('error', error => {
      if (this.installAttempt) { this.installAttempt.fail(error); return; }
      if (this.installing) { this.installing = false; this.update({ status: 'error', error: '检查或下载更新失败，请检查网络后重试。' }); }
    });
  }

  configure(channel, betaAgreement) {
    this.betaAgreement = betaAgreement;
    const agreed = betaAgreement === BETA_AGREEMENT_VERSION;
    if (this.updater) {
      this.updater.allowPrerelease = channel === 'beta' && agreed;
      this.updater.allowDowngrade = false;
    }
    return { channel, agreementVersion: BETA_AGREEMENT_VERSION, agreed };
  }

  setChannel(channel, betaAgreement = this.betaAgreement) {
    assertUpdateChannel(channel);
    this.cancelInstall();
    this.revision++;
    this.active?.cancellationToken?.cancel();
    this.request = null;
    this.update({ ...this.configure(channel, betaAgreement), status: this.updater ? 'idle' : 'unavailable', version: null, percent: 0, error: null });
    return this.check();
  }

  current(operation) { return !!operation && operation.revision === this.revision && !this.disposed; }
  allows(version) {
    return typeof version === 'string' && !!semver.valid(version) && semver.gt(version, this.state.currentVersion) &&
      (!semver.prerelease(version) || this.state.channel === 'beta' && this.state.agreed);
  }

  autoFailed() { return this.autoFailedVersion !== null && this.state.version === this.autoFailedVersion; }
  getState() { return { ...this.state, ...(this.autoFailed() && { autoFailed: true }) }; }
  setAutoFailed(version) {
    if (this.autoFailedVersion === version) return;
    this.autoFailedVersion = version;
    if (this.autoFailed()) this.update({});
  }
  // What the automatic install does or waits for (features/updates/auto-install.cjs).
  setAuto(auto) { if (JSON.stringify(auto) !== JSON.stringify(this.state.auto)) this.update({ auto }); }
  // From just before the last look until the app has closed or stays after all (features/updates/ipc.cjs): the window covers itself.
  setRestarting(restarting) { if (restarting !== this.state.restarting) this.update({ restarting }); }
  // A downloaded version that is not about to install itself: left to the owner, cancelled or put off.
  setAside() { return this.state.status === 'ready' && (this.autoFailed() || ['cancelled', 'postponed'].includes(this.state.auto?.waitingFor)); }
  setAutoUpdate(on) {
    const intervalMs = on ? AUTO_CHECK_INTERVAL_MS : this.calmIntervalMs;
    if (intervalMs === this.intervalMs) return;
    this.intervalMs = intervalMs;
    if (this.interval) this.schedule(intervalMs, 'interval');
  }
  update(patch) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    if (this.state.status !== 'ready') this.state.auto = null;
    // A listener may change the state again: the changes are told one after the other, so nobody hears an older state last.
    this.untold = true;
    if (this.telling) return;
    this.telling = true;
    try { while (this.untold) { this.untold = false; this.onChange(this.getState()); } } finally { this.telling = false; }
  }

  clearTimers() { clearTimeout(this.initialTimer); clearTimeout(this.interval); this.initialTimer = this.interval = undefined; }

  schedule(delay, key) {
    if (!this.started || !this.updater || this.disposed) return;
    this.clearTimers();
    this[key] = setTimeout(() => {
      this[key] = undefined;
      void this.check().finally(() => { if (!this.request && !this.initialTimer && !this.interval) this.schedule(this.intervalMs, 'interval'); });
    }, delay);
    this[key].unref?.();
  }

  start() {
    if (!this.updater || this.started || this.disposed) return;
    this.started = true;
    this.schedule(this.initialDelayMs, 'initialTimer');
  }

  check() {
    if (this.updater && !this.disposed && this.setAside()) return this.checkPast().then(() => this.getState());
    if (!this.updater || this.disposed || ['downloading', 'ready'].includes(this.state.status)) return Promise.resolve(this.getState());
    if (this.request) return this.request;
    this.clearTimers();
    const operation = { revision: this.revision, version: null, cancellationToken: null, download: null };
    this.update({ status: 'checking', version: null, percent: 0, error: null });
    // electron-updater coalesces checks and downloads. Drain the cancelled operation before starting its replacement.
    const checked = this.pending.then(() => {
      if (!this.current(operation)) return;
      this.active = operation;
      return this.runCheck(operation);
    });
    this.pending = checked.then(() => operation.download).finally(() => { if (this.active === operation) this.active = null; });
    const request = checked.then(() => this.getState()).finally(() => {
      if (this.request === request) this.request = null;
      if (this.started && !this.disposed && !this.request) this.schedule(this.intervalMs, 'interval');
    });
    this.request = request;
    return request;
  }

  // A version set aside stays ready, and does not keep a newer one from being found and tried.
  checkPast() {
    const { revision } = this, { version } = this.state;
    const look = this.pending.then(() => this.updater.checkForUpdates()).then(result => {
      const found = result?.isUpdateAvailable ? result.updateInfo?.version : null;
      if (revision === this.revision) this.update({ checkedAt: Date.now() });
      return revision === this.revision && !this.disposed && !this.installing && !this.state.restarting && this.state.status === 'ready' && this.allows(found) && semver.gt(found, version);
    }).catch(() => false);
    this.pending = look;
    return look.then(newer => {
      if (!newer) return;
      this.update({ status: 'idle', version: null, percent: 0 });
      return this.check();
    });
  }

  async runCheck(operation) {
    try {
      const result = await this.updater.checkForUpdates();
      operation.cancellationToken = result?.cancellationToken;
      if (!this.current(operation)) { operation.cancellationToken?.cancel(); return; }
      const checkedAt = Date.now();
      if (!result?.isUpdateAvailable || !this.allows(result.updateInfo?.version)) {
        this.update({ checkedAt, status: 'current', version: null, percent: 0, error: null });
        return;
      }
      operation.version = result.updateInfo.version;
      this.update({ checkedAt, status: 'downloading', version: operation.version, percent: 0, error: null });
      operation.download = Promise.resolve(this.updater.downloadUpdate(operation.cancellationToken)).catch(() => {
        if (this.current(operation) && this.state.status === 'downloading') this.update({ status: 'error', error: '更新下载失败，请检查网络后重试。' });
      });
    } catch {
      if (this.current(operation)) this.update({ status: 'error', error: '检查或下载更新失败，请检查网络后重试。' });
    }
  }

  installerFile() {
    // LinuxUpdater escapes installerPath for /bin/bash -c; read the raw filesystem path when available.
    const helper = this.updater?.downloadedUpdateHelper;
    if (helper && 'file' in helper) return helper.file;
    return 'installerPath' in this.updater ? this.updater.installerPath : this.downloadedFile;
  }

  canInstall() {
    if (!this.updater || this.disposed || this.state.status !== 'ready' || !this.allows(this.state.version)) return false;
    // Check the path quitAndInstall will actually launch, including after the confirmation dialog.
    const helper = this.updater.downloadedUpdateHelper;
    const hasPath = 'installerPath' in this.updater || !!(helper && 'file' in helper);
    if (!hasPath && this.downloadedFile === undefined && this.state.distribution !== 'installed') return true;
    const file = this.installerFile();
    if (readableInstaller(file)) return true;
    this.update({ status: 'error', version: null, percent: 0, error: MISSING_INSTALLER });
    return false;
  }

  assertCanInstall() {
    if (!this.canInstall()) throw new Error(this.state.error === MISSING_INSTALLER ? MISSING_INSTALLER : '更新尚未下载完成。');
  }

  failInstall(error) {
    this.installing = false;
    const message = installErrorMessage(error, this.installerFile());
    this.update({ status: 'error', version: null, percent: 0, error: message });
    return new Error(message);
  }

  quitHook() {
    if (this.appQuitHook) return this.appQuitHook;
    const app = this.updater.app, own = Object.hasOwn(app, 'quit'), orig = app.quit;
    const hook = {
      app, orig, active: null, suppressed: 0,
      restore: () => {
        if (hook.active || hook.suppressed > 0 || this.appQuitHook !== hook) return;
        if (own) app.quit = orig; else delete app.quit;
        this.appQuitHook = null;
      },
    };
    app.quit = () => {
      if (hook.suppressed > 0) { hook.suppressed--; hook.restore(); return; }
      if (hook.active) { hook.active.onQuit(); return; }
      orig.call(app);
    };
    return (this.appQuitHook = hook);
  }

  // Guards Windows NsisUpdater.quitAndInstall so the app quits only once spawnLog (or its elevation fallback) succeeds.
  installWindows(beforeQuit) {
    if (this.installAttempt) return Promise.resolve({ ok: false });
    const updater = this.updater, hook = this.quitHook();
    const ownSpawn = Object.hasOwn(updater, 'spawnLog'), origSpawn = updater.spawnLog;
    let spawns = 0, started = false, quitRequested = false, settled = false, inCall = false, firstError = null, lastError = null;
    const { promise, resolve } = Promise.withResolvers();
    const detach = () => {
      if (ownSpawn) updater.spawnLog = origSpawn; else delete updater.spawnLog;
      if (this.installAttempt === attempt) this.installAttempt = null;
      if (hook.active === attempt) { hook.active = null; if (!inCall) hook.restore(); }
    };
    const finishPendingQuit = () => {
      if (inCall) return;
      if (updater.quitAndInstallCalled && !quitRequested) hook.suppressed++;
      updater.quitAndInstallCalled = false;
    };
    const stop = getOutcome => {
      if (settled) return;
      settled = true; finishPendingQuit(); detach(); resolve(getOutcome());
    };
    const completeQuit = () => {
      if (settled) return;
      settled = true; detach(); beforeQuit?.(true);
      try { hook.orig.call(hook.app); resolve({ ok: true }); }
      catch (error) { updater.quitAndInstallCalled = false; resolve({ ok: false, error: this.failInstall(error) }); }
    };
    const attempt = {
      onQuit: () => { quitRequested = true; if (started) completeQuit(); },
      cancel: () => stop(() => ({ ok: false })),
      fail: error => stop(() => ({ ok: false, error: this.failInstall(
        error?.code === 'ENOENT' && ['EPERM', 'EACCES'].includes(firstError?.code) && readableInstaller(this.installerFile()) ? firstError : error,
      ) })),
    };
    this.installAttempt = hook.active = attempt;
    updater.spawnLog = (...args) => {
      spawns++;
      let pending;
      // The installer must outlive the app it replaces.
      try { pending = Promise.resolve(this.startOutside ? this.startOutside(...args) : origSpawn.apply(updater, args)); }
      catch (error) { pending = Promise.reject(error); }
      pending.then(() => {
        spawns--;
        if (!settled) { started = true; if (quitRequested) completeQuit(); }
      }, error => {
        spawns--; firstError ??= error; lastError = error;
        // Wait a microtask so NsisUpdater's EACCES/UNKNOWN elevation fallback can start its own spawnLog first.
        queueMicrotask(() => { if (!settled && !started && spawns === 0) attempt.fail(lastError); });
      });
      return pending;
    };
    this.installing = true;
    inCall = true;
    try { updater.quitAndInstall(true, true); }
    catch (error) {
      inCall = false; this.installing = false; updater.quitAndInstallCalled = false;
      if (!settled) { settled = true; detach(); resolve({ ok: false, error }); }
      throw error;
    }
    inCall = false;
    if (settled) { finishPendingQuit(); hook.restore(); }
    else if (!updater.quitAndInstallCalled && spawns === 0) { if (started) completeQuit(); else attempt.fail(lastError); }
    return promise;
  }

  // beforeQuit is told whether the installer runs already: only Windows starts it before the app quits.
  install(beforeQuit) {
    this.assertCanInstall();
    if (isWindowsUpdater(this.updater)) return this.installWindows(beforeQuit);
    beforeQuit?.();
    this.installing = true;
    try {
      this.updater.quitAndInstall(true, true);
    } catch (error) {
      this.installing = false;
      throw error;
    }
  }
  cancelInstall() { this.installAttempt?.cancel(); this.installing = false; if (this.updater && 'quitAndInstallCalled' in this.updater) this.updater.quitAndInstallCalled = false; }
  dispose() { this.disposed = true; this.started = false; this.cancelInstall(); this.appQuitHook?.restore(); this.active?.cancellationToken?.cancel(); this.clearTimers(); }
}

module.exports = { BETA_AGREEMENT_VERSION, assertUpdateChannel, UpdateManager, isInstalledBuild, distributionOf };
