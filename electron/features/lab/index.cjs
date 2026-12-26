const process = require('node:process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createLabWindow } = require('./window.cjs');
const { registerLabIpc } = require('./ipc.cjs');
const { translate } = require('../../i18n.cjs');
const { claudeBackgroundEnvironment } = require('../../shared/claude-background.cjs');
const MAX_CLEANUP_BYTES = 16 * 1024 * 1024;

async function hasLabResidue(userData, files = fs) {
  const directory = path.join(userData, 'lab');
  let names;
  try { names = await files.readdir(directory); }
  catch (error) { return error.code !== 'ENOENT'; }
  if (!names.length) return false;
  if (names.includes('active')) return true;
  if (names.includes('pending-cleanup.json')) {
    try {
      const file = path.join(directory, 'pending-cleanup.json');
      const stat = await files.lstat(file);
      if (!stat.isFile() || stat.size > MAX_CLEANUP_BYTES) return true;
      const entries = JSON.parse(await files.readFile(file, 'utf8'));
      if (!Array.isArray(entries) || entries.length > 0) return true;
    } catch { return true; }
  }
  for (const folder of ['private', 'references']) {
    if (!names.includes(folder)) continue;
    try {
      if ((await files.readdir(path.join(directory, folder))).length > 0) return true;
    } catch (error) { if (error.code !== 'ENOENT') return true; }
  }
  return false;
}

function createLab({ app, userData = app.getPath('userData'), root = path.resolve(__dirname, '../../..'), getProjects, getSettings,
  getMainWindow, BrowserWindow, ipcMain, devUrl = null, getUiZoom, backgroundColor, records, helper = path.join(root, 'integration/dispatch.cjs'),
  t = (source, values) => translate(getSettings().language, source, values), platform = process.platform,
  safeStorage, processBudget, engine, hasCleanupResidue = hasLabResidue, engineFactory = options => {
    const { LabEngine } = require('./engine.cjs');
    return new LabEngine({ ...options, prices: require('../dashboard/prices.json'),
      safeStorage: options.safeStorage ?? (process.versions.electron ? require('electron').safeStorage : undefined) });
  } }) {
  let timer = null, starter = null, disposed = false, instance = engine, initializing = null, unsubscribe = null, held = false;
  const labWindow = createLabWindow({ BrowserWindow, getSettings, getMainWindow, getUiZoom, backgroundColor, root, devUrl, platform, t,
    onSeen: () => { if (held) changed(); } });
  const changed = () => {
    if (disposed || timer || !labWindow.getWindow()) return;
    // The whole list is not read and sent four times a second to a window nobody sees.
    held = !labWindow.seen();
    if (held) return;
    timer = setTimeout(async () => {
      timer = null;
      try {
        const experiments = await instance.list(), window = labWindow.getWindow();
        if (!disposed && window && !window.isDestroyed()) window.webContents.send('lab:changed', experiments);
      } catch {}
    }, 250);
    timer.unref?.();
  };
  const connect = selected => {
    // Initialization failures belong to lab requests, not to the application's startup promise.
    void selected.ready?.catch(() => {});
    if (disposed) { selected.close(); throw new Error(t('实验室已关闭。')); }
    instance = selected; unsubscribe = selected.subscribe(changed);
    return selected;
  };
  const initialize = async () => {
    if (disposed) return Promise.reject(new Error(t('实验室已关闭。')));
    if (!initializing) initializing = instance ? Promise.resolve(connect(instance)) : Promise.resolve().then(() =>
      engineFactory({ userData, getProjects, helper, records, t, safeStorage, platform, processBudget,
        env: () => claudeBackgroundEnvironment(process.env, getSettings()?.claudeBackgroundTasks) })).then(connect);
    return initializing;
  };
  const schedule = () => {
    if (disposed || starter || initializing) return;
    starter = setImmediate(() => {
      starter = null;
      if (disposed || initializing) return;
      const check = hasCleanupResidue(userData);
      if (check === true) { void initialize().catch(() => {}); return; }
      if (check === false) return;
      void Promise.resolve(check).then(needed => {
        if (needed && !disposed && !initializing) void initialize().catch(() => {});
      }, () => {});
    });
    starter.unref?.();
  };
  const main = getMainWindow();
  if (main?.isVisible?.()) schedule();
  else main?.once('show', schedule);
  const open = async () => {
    if (disposed) return;
    await labWindow.open();
    void initialize().catch(() => {});
  };
  const deferred = Object.fromEntries(['list', 'projects', 'sources', 'aaKey', 'sample', 'estimate', 'start', 'stop', 'remove']
    .map(action => [action, (...args) => initialize().then(selected => selected[action](...args))]));
  const releaseIpc = registerLabIpc({ ipcMain, labWindow, getMainWindow, engine: deferred, open, devUrl, t });
  return { open, sync: () => labWindow.sync(), waitForQuit: () => instance?.waitForQuit() ?? null, dispose() {
    if (disposed) return;
    disposed = true; clearTimeout(timer); clearImmediate(starter); timer = null; starter = null;
    main?.removeListener('show', schedule); unsubscribe?.(); releaseIpc(); instance?.close();
    const window = labWindow.getWindow(); if (window && !window.isDestroyed()) window.close();
  } };
}

module.exports = { createLab, hasLabResidue };
