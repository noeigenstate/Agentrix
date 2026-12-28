// The app's one pass over the database logs that agy left before (wal.cjs). Only the desktop loads it, never a role's process or a server.
const fs = require('node:fs/promises');
const path = require('node:path');
const { conversationsIn, ownLog, emptyIdleLog } = require('./wal.cjs');

const LOG = /^([0-9a-f-]{36})\.db-wal$/i;
const START_DELAY_MS = 120000, PAUSE_MS = 1000, SETTLED_MS = 60000;

async function foldersIn(folder) {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory()).map(entry => path.join(folder, entry.name));
}

// Has `empty` empty the logs that sessions left in every profile, also those of older versions, one at a time. A log written a moment
// ago may belong to a conversation that is just starting, so the next sweep or close takes it.
async function sweepLogs({ dataDir, empty, now = Date.now, stopped = () => false,
  pause = () => new Promise(resolve => setTimeout(resolve, PAUSE_MS).unref()) }) {
  const top = await foldersIn(path.resolve(dataDir, 'agy'));
  for (const profile of [...top, ...(await Promise.all(top.map(foldersIn))).flat()]) {
    for (const name of await fs.readdir(conversationsIn(profile)).catch(() => [])) {
      if (stopped()) return;
      const conversation = { dataDir, profile, sessionId: LOG.exec(name)?.[1] };
      const own = conversation.sessionId && await ownLog(conversation);
      if (!own || now() - own.at < SETTLED_MS) continue;
      await empty(conversation);
      await pause();
    }
  }
}

// One sweep a while after the app started, until it quits.
function startLogSweep({ app, setTimer = setTimeout, clearTimer = clearTimeout, ...options }) {
  let ended = false;
  const timer = setTimer(() => sweepLogs({ ...options, stopped: () => ended }).catch(() => {}), START_DELAY_MS);
  timer?.unref?.();
  app.once('before-quit', () => { ended = true; clearTimer(timer); });
}

// The app makes a runtime for each role too; all share one sweep.
let sweeping = false;
function startAppSweep({ dataDir, ...holders }) {
  if (sweeping || !dataDir) return;
  sweeping = true;
  startLogSweep({ dataDir, empty: conversation => emptyIdleLog(conversation, holders), app: require('electron').app });
}

module.exports = { sweepLogs, startLogSweep, startAppSweep };
