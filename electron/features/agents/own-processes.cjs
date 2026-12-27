const { spawn, execFile } = require('node:child_process');

// What a CLI of this app starts (commands, background tasks, services, programs that detached themselves) ends with that CLI,
// however it ends, and nothing else does. On Windows each CLI is in a job of its own inside the app's (integration/process-job.cs);
// elsewhere it leads a process group, and what left that group cannot be told from the owner's programs and is left alone.
// Main turns this on at its start; until then, and in a role's helper, whose own job ends all it started, a CLI starts as any program.
const HELPER_TIMEOUT_MS = 10_000, OWN_TIMEOUT_MS = 5000;
let settings = null;
const groups = new WeakMap(), leaving = new Set();

function endOwnedProcesses({ helper = null, platform = process.platform, report = error => console.error('Own processes:', error.message) } = {}) {
  settings = { helper, windows: platform === 'win32', report };
}

const ask = (helper, args, timeout) => new Promise((resolve, reject) => {
  execFile(helper, args, { windowsHide: true, encoding: 'utf8', timeout }, (error, stdout, stderr) => {
    if (error) reject(new Error(`${args[0]}: ${stderr.trim() || error.message}`)); else resolve(stdout);
  });
});

const running = child => child.exitCode === null && child.signalCode === null;

function ownWindows(child, { helper, report }) {
  // The CLI hears nothing before it is in its job, so nothing it is asked to start can be outside.
  child.stdin.cork();
  const job = ask(helper, ['own', String(child.pid)], OWN_TIMEOUT_MS).catch(error => { if (running(child)) report(error); return null; });
  void job.then(() => child.stdin.uncork());
  return async () => { const handle = await job; if (handle) await ask(helper, ['end', handle], HELPER_TIMEOUT_MS).catch(report); };
}

function ownPosix({ pid }) {
  return () => {
    const group = require('./dispatch-control.cjs').endLeftGroup(pid);
    leaving.add(group);
    return group.ended.then(() => { leaving.delete(group); });
  };
}

// `spawn` for a CLI whose stdin is a pipe.
function spawnOwned(file, args, options) {
  if (!settings || settings.windows && !settings.helper) return spawn(file, args, options);
  const child = spawn(file, args, settings.windows ? options : { ...options, detached: true });
  if (child.pid === undefined) return child;
  const group = { kept: false, end: settings.windows ? ownWindows(child, settings) : ownPosix(child) };
  groups.set(child, group);
  child.once('exit', () => { if (!group.kept) void endOwned(child); });
  return child;
}

// A conversation that only rests its CLI keeps what the CLI started until it closes (endOwned).
function keepOwned(child) {
  const group = groups.get(child);
  if (group) group.kept = true;
}

// Once per CLI: its job's handle is given back, and Windows may give the number to something else.
function endOwned(child) {
  const group = groups.get(child);
  if (!group) return Promise.resolve();
  // A kept group's number can have been given away since, and no longer proves whose it is.
  if (group.kept && !settings.windows) return Promise.resolve();
  return group.ended ??= group.end();
}

// At quit on macOS and Linux the groups still in their moment to leave end now; on Windows the app's job ends them all.
function endLeaving() { for (const group of leaving) group.now(); }

module.exports = { endOwnedProcesses, spawnOwned, keepOwned, endOwned, endLeaving };
