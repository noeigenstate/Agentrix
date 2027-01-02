const { createProcessJob } = require('./process-job.cjs');

const RUNTIME_FOLDER = /^runtime-[a-zA-Z0-9]+$/;
const QUIT_TIMEOUT = 5000, MEMORY_FLUSH_MS = 1500;

function removeRuntimeFolder({ fs, path, retryFileOperation }, root, folder) {
  if (path.relative(root, path.dirname(folder)) || !RUNTIME_FOLDER.test(path.basename(folder))) return;
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return;
  if (path.relative(folder, fs.realpathSync(folder))) return;
  retryFileOperation(() => fs.rmSync(folder, { recursive: true, force: true }));
}

function cleanStaleRuntimeFolders(deps, directory, current) {
  const { fs, path, report } = deps;
  try {
    const root = fs.realpathSync(directory);
    const currentName = path.basename(current);
    // A runtime tree also contains its worker directories, including private hook settings.
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === currentName || !RUNTIME_FOLDER.test(entry.name)) continue;
      try { removeRuntimeFolder(deps, root, path.join(root, entry.name)); }
      catch (error) { report(error); }
    }
  } catch (error) { report(error); }
}

async function startNativeWithWarnings({ store, start, recover, onFailure, report }) {
  try { await start(); }
  catch (error) {
    report(error);
    await onFailure?.();
    store.warnings.push('原生会话暂不可用，请重试。');
  }
  store.warnings.push(...recover());
}

function quitSteps(host, reportDispatchFailure) {
  const { app, report, disposeDispatchInbox, dashboardWindow,
    attentionTimer, voiceManager, fileOperations, routing, nativeSessions, claudeRuntime, updateManager, projectAccounts,
    codexAccounts, claudeAccounts, stateTimer, sessions, disposeTerminal,
    sshAuth, eventServer, dispatchControl, tray, cleanupAskpass, runtimeDir, fs, path, dashboard } = host;
  const quitTimeout = host.quitTimeout ?? QUIT_TIMEOUT;
  const drains = [];
  const run = (operation, onError = report) => {
    try {
      const result = operation();
      if (result && typeof result.then === 'function') {
        const drain = Promise.resolve(result).catch(onError);
        drains.push(drain);
        return drain;
      }
    } catch (error) { onError(error); }
  };
  // Before any session or member closes: what is at work now waits for the owner at the next start (carry-on.cjs).
  run(() => host.keepWork?.());
  run(disposeDispatchInbox);
  run(() => host.ciWatch?.dispose());
  run(() => host.schedules?.dispose());
  run(() => dashboardWindow?.dispose());
  clearTimeout(attentionTimer);
  run(() => host.clearTimers?.());
  run(() => voiceManager?.close());
  run(() => host.voiceSegments?.close?.());
  run(() => fileOperations?.cancel());
  run(() => fileOperations?.cleanupCache?.());
  run(() => routing?.close());
  host.quitting = true;
  const nativeDrain = run(() => nativeSessions?.close());
  // It ends the Claude members too, beside the leads, so that two that do not answer take the time of one. Their helpers hear no more
  // of it: the control channel closes after the leads, and that tells them that the app closed, not that they failed.
  run(() => dispatchControl?.leave?.());
  run(() => claudeRuntime?.close());
  run(() => updateManager?.dispose());
  run(() => host.cliUpdates?.dispose?.());
  run(() => host.disposeSessionFiles?.());
  run(() => host.roomHost?.dispose?.());
  run(() => projectAccounts.close());
  run(() => codexAccounts.dispose());
  run(() => claudeAccounts.dispose());
  clearTimeout(stateTimer);
  host.stateTimer = null;
  for (const id of sessions.keys()) run(() => disposeTerminal(id, { preserveNative: !!nativeSessions }));
  // Native sessions still finishing use the control channel, SSH links and runtime folder: those wait for them, within the budget.
  const closed = nativeDrain && nativeClosed(nativeDrain, quitTimeout);
  const afterNative = (operation, onError) => run(closed ? () => closed.then(operation) : operation, onError);
  afterNative(() => host.flushRestore?.());
  afterNative(() => host.flushRooms?.());
  run(() => sshAuth?.close());
  run(() => eventServer?.close());
  afterNative(() => dispatchControl?.close(), reportDispatchFailure);
  afterNative(() => host.closeRemoteLinks?.());
  afterNative(() => host.endLeaving?.());
  run(() => tray?.destroy());
  run(cleanupAskpass);
  if (runtimeDir) afterNative(() => removeRuntimeFolder(host, fs.realpathSync(app.getPath('userData')),
    path.join(fs.realpathSync(path.dirname(runtimeDir)), path.basename(runtimeDir))));
  run(() => dashboard.waitForQuit());
  if (host.flushMemory) run(() => flushMemoryOnQuit(host.flushMemory, nativeDrain, quitTimeout));
  return drains;
}

const closeBudget = quitTimeout => Math.max(0, quitTimeout - MEMORY_FLUSH_MS - 50);

// Native sessions closed, or the time left before the memory flush has run out.
async function nativeClosed(nativeDrain, quitTimeout) {
  let timer;
  try { await Promise.race([nativeDrain, new Promise(resolve => { timer = setTimeout(resolve, closeBudget(quitTimeout)); })]); }
  finally { clearTimeout(timer); }
}

async function flushMemoryOnQuit(flush, nativeDrain, quitTimeout) {
  const deadline = Date.now() + quitTimeout;
  await nativeClosed(nativeDrain, quitTimeout);
  await flush(Math.min(MEMORY_FLUSH_MS, Math.max(1, deadline - Date.now())));
}

function canCloseWindow(window) {
  return Boolean(window && !window.isDestroyed?.() && typeof window.close === 'function'
    && typeof window.once === 'function' && typeof window.webContents?.once === 'function');
}

// Closes the main window and waits for it to either finish closing or be held open by beforeunload.
function closeWindowForQuit(window, onCancel) {
  if (!canCloseWindow(window)) return Promise.resolve(true);
  // Kept from before the close: reading webContents of a closed window throws, also in its 'closed' event.
  const contents = window.webContents;
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.off?.('close', onClose);
      window.off?.('closed', onClosed);
      contents.off?.('will-prevent-unload', onPrevented);
    };
    const finish = closed => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!closed) onCancel?.();
      resolve(closed);
    };
    const onClose = event => { if (event?.defaultPrevented === true) finish(false); };
    const onClosed = () => finish(true);
    const onPrevented = () => finish(false);
    window.once('close', onClose);
    window.once('closed', onClosed);
    contents.once('will-prevent-unload', onPrevented);
    try {
      window.close();
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
    }
  });
}

function registerQuit(host) {
  let phase;
  const resetPendingClose = () => {
    if (phase === 'closing') phase = undefined;
    host.quitting = false;
    host.updatesIpc?.cancelInstall?.();
  };
  const drain = () => {
    const { app, report, quitTimeout = QUIT_TIMEOUT } = host;
    if (phase === 'draining' || phase === 'done') return;
    phase = 'draining';
    host.updatesIpc?.leave?.();
    // Once the deadline has reported the timeout, a late role rejection must not report it again.
    const drains = quitSteps(host, error => { if (phase === 'draining') report(error); });
    let timer;
    const deadline = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), quitTimeout); });
    void Promise.race([Promise.allSettled(drains), deadline]).then(result => {
      clearTimeout(timer);
      phase = 'done';
      if (result === 'timeout') report(new Error('Timed out waiting for shutdown cleanup.'));
      app.quit();
    });
  };
  host.app.on('before-quit', event => {
    const { platform, quitting, window, showWindow, requestQuit, report } = host;
    // On macOS the Dock's Quit and logging out reach here directly.
    if (platform === 'darwin' && !quitting && window && !window.isDestroyed()) {
      event.preventDefault(); showWindow(); requestQuit().catch(report); return;
    }
    if (phase === 'done') return;
    event.preventDefault();
    if (phase === 'draining' || phase === 'closing') return;
    // Close the main window before draining so a beforeunload veto leaves running terminals and services intact.
    if (canCloseWindow(window)) {
      phase = 'closing';
      host.quitting = true;
      void closeWindowForQuit(window, resetPendingClose).then(closed => {
        if (closed) drain();
      }, error => {
        resetPendingClose();
        report?.(error);
      });
      return;
    }
    drain();
  });
}

module.exports = { createProcessJob, registerQuit, closeWindowForQuit, cleanStaleRuntimeFolders, startNativeWithWarnings };
