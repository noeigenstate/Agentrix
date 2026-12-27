// On Windows the app opens web addresses and folders through `process-job.exe open <target>`, not Electron's shell. A desktop
// check loads this into the main process before it opens anything: `opened` gets each target and nothing really opens.
// It is loaded with process.mainModule.require, because a packaged app takes neither `-r` nor NODE_OPTIONS=--require.
// The app took its execFile when it started, so the catch sits below it, where every child process starts.
const path = require('node:path');
const { ChildProcess } = require('node:child_process');

module.exports = function catchOpens(opened) {
  if (process.platform !== 'win32') return;
  const { spawn } = ChildProcess.prototype;
  ChildProcess.prototype.spawn = function (options) {
    const [, command, target] = options.args ?? [];
    if (path.basename(options.file) !== 'process-job.exe' || command !== 'open') return spawn.call(this, options);
    opened(target);
    // The app waits for the helper to succeed, so a command that does nothing takes its place.
    const file = process.env.ComSpec;
    return spawn.call(this, { ...options, file, args: [file, '/d', '/c', 'exit 0'] });
  };
};
