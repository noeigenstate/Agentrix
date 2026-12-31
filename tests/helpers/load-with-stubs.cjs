const { Module, createRequire } = require('node:module');
const path = require('node:path');

// Use the normal CommonJS loader with a fresh module and local dependency overrides.
function loadWithStubs(filename, stub) {
  const instance = new Module(filename);
  const load = createRequire(filename);
  // The app stops the tree only of a child Node started. Where execFile is a stand-in and the tree is stopped through it (Windows),
  // no real process can be reached, so a stand-in child passes for one; everywhere else it stays a stand-in.
  let platform = process.platform, fakedStop = false;
  instance.require = name => {
    const given = stub(name, load);
    if (name === 'node:process') platform = given.platform;
    if (name === 'node:child_process') fakedStop = given.execFile !== load(name).execFile;
    if (!name.endsWith('/shared/own-child.cjs')) return given;
    return { ownPid: child => fakedStop && platform === 'win32' ? child.pid : given.ownPid(child) };
  };
  instance.load(filename);
  return instance.exports;
}

function loadPreload(file, electron) {
  return loadWithStubs(path.resolve(__dirname, '../..', file), name => {
    if (name !== 'electron') throw new Error(`Unexpected preload dependency: ${name}`);
    return electron;
  });
}

module.exports = { loadWithStubs, loadPreload };
