const fs = require('node:fs');
const { writeFileAtomic } = require('../../atomic-write.cjs');

// How often a busy app is looked at again, and how long nobody may have touched it.
const LOOK_MS = 60_000, IDLE_MS = 5 * 60_000;

// The system's dialogs, and whether one is open.
function countDialogs(dialog) {
  let open = 0;
  const counted = name => async (...args) => {
    open++;
    try { return await dialog[name](...args); } finally { open--; }
  };
  return { showMessageBox: counted('showMessageBox'), showOpenDialog: counted('showOpenDialog'), showSaveDialog: counted('showSaveDialog'),
    showErrorBox: (...args) => dialog.showErrorBox(...args), anyOpen: () => open > 0 };
}

// The version the last automatic install was for, and how the window stood then: written before the install begins, so a crash at any
// moment after it still counts as the one try.
function readTried(file, report) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') report(error); return null; }
}

// Installs a downloaded update once the app is idle, through the same install as the owner's button and without its questions.
// blocker() says at once whether something stands against it, laterBlocker() what takes a moment to find out; either gives null for nothing.
// openAs: how the window stood before the automatic install this start comes from, else null.
function createAutoInstall({ app, file, updateManager, updatesIpc, enabled, inUse, blocker, laterBlocker, windowPlace, argv = process.argv,
  report = error => console.error('Automatic update:', error), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const last = readTried(file, report), openAs = argv.includes('--updated') && last?.window || null;
  let tried = last?.version ?? null, lastInput = now(), timer = null, looking = false;

  function save(window) {
    try { writeFileAtomic(file, JSON.stringify({ version: tried, ...(window && { window }) }), undefined, { flush: true }); return true; }
    catch (error) { report(error); return false; }
  }
  function forget() {
    tried = null;
    try { fs.rmSync(file, { force: true }); } catch (error) { report(error); }
  }
  // The owner's own install of it later opens the window as usual, so how it stood is dropped.
  function fail(version) {
    tried = version;
    save();
    updateManager.setAutoFailed(version);
    // An installer that did not start took the update with it: it is fetched again for the owner to start.
    if (updateManager.getState().status === 'error') void updateManager.check();
  }

  function later(run, ms) { clearTimer(timer); timer = setTimer(run, ms); timer?.unref?.(); }
  function plan() {
    clearTimer(timer); timer = null;
    const { status, version } = updateManager.getState();
    if (looking || !enabled() || status !== 'ready') return;
    if (version === tried) return updateManager.setAutoFailed(version);
    later(look, Math.max(LOOK_MS, lastInput + IDLE_MS - now()));
  }
  function mayInstall(version) {
    const state = updateManager.getState();
    try { return enabled() && state.status === 'ready' && state.version === version && !inUse() && now() - lastInput >= IDLE_MS && !blocker(); }
    catch (error) { report(error); return false; }
  }
  async function quietToo() {
    try { return !await laterBlocker(); } catch (error) { report(error); return false; }
  }
  function begin(version) {
    tried = version;
    return save(windowPlace());
  }
  async function look() {
    const { version, channel } = updateManager.getState();
    if (!mayInstall(version)) return plan();
    let started = false, failed = false;
    looking = true;
    try {
      if (await quietToo() && mayInstall(version)) started = await updatesIpc.installUnasked((_current, hold) => mayInstall(version) && begin(version) && hold());
    } catch (error) { report(error); failed = true; }
    looking = false;
    // An app that is still here a while after it was told to quit did not install.
    if (started) return later(() => { updatesIpc.cancelInstall(); fail(version); plan(); }, LOOK_MS);
    if (failed || tried === version) {
      if (enabled() && updateManager.getState().channel === channel) fail(version); else forget();
    }
    plan();
  }

  if (tried === updateManager.getState().currentVersion) forget();
  else if (tried) {
    if (last.window) save();
    updateManager.setAutoFailed(tried);
  }
  const noteInput = () => { lastInput = now(); };
  for (const event of ['browser-window-focus', 'browser-window-blur']) app.on(event, noteInput);
  app.on('web-contents-created', (_event, contents) => { for (const event of ['input-event', 'before-input-event']) contents.on(event, noteInput); });
  plan();
  return {
    openAs, stateChanged: plan,
    // An install already begun goes on: its installer would end an app that stayed.
    settingsChanged() {
      updateManager.setAutoUpdate(enabled());
      plan();
    },
  };
}

module.exports = { createAutoInstall, countDialogs };
