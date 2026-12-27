const { StringDecoder } = require('node:string_decoder');
const { spawnOwned, keepOwned, endOwned } = require('../agents/own-processes.cjs');
const STDERR_DRAIN_MS = 200, DRAINED = 'exit-after-stderr';

// A Claude Code on this computer, started as the Agent SDK starts one itself (sdk.mjs spawnLocalProcess, 0.3.332; the same options and the
// same late exit are compared in tests/claude-owner-process.test.cjs). The SDK ends it as before: this only holds the process, whose own
// exit `exited` and `ended` tell. The SDK reports a query's end while a CLI that is slow to leave still runs. All the CLI started ends
// with it (agents/own-processes.cjs); after `keep` only with `endKept`.
function startLocalProcess({ command, args, cwd, env, signal }, onStderr) {
  const child = spawnOwned(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], signal, env, windowsHide: true });
  const decoder = new StringDecoder('utf8'), ended = Promise.withResolvers();
  // One that could not be started has no exit to hear.
  if (child.pid === undefined) ended.resolve();
  let drained = false, told = false, timer;
  // The SDK hears the exit once stderr is read, for the reason it holds. A process the CLI left behind can hold stderr open.
  const tell = () => {
    if (told) return;
    told = true;
    clearTimeout(timer);
    child.emit(DRAINED, child.exitCode, child.signalCode);
    child.stderr.unref();
  };
  child.stderr.on('data', chunk => { if (!told) onStderr(decoder.write(chunk)); }).on('error', () => {});
  child.stderr.once('close', () => { drained = true; if (exited()) tell(); });
  child.once('exit', () => {
    ended.resolve();
    if (drained) tell();
    else timer = setTimeout(tell, STDERR_DRAIN_MS);
  });
  const exited = () => child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
  const nameOf = name => name === 'exit' ? DRAINED : name;
  return { pid: child.pid, exited, ended: ended.promise, keep: () => keepOwned(child), endKept: () => endOwned(child), process: { stdin: child.stdin, stdout: child.stdout, kill: child.kill.bind(child),
    get killed() { return child.killed; }, get exitCode() { return child.exitCode; }, get signalCode() { return child.signalCode; },
    on: (name, listener) => child.on(nameOf(name), listener), once: (name, listener) => child.once(nameOf(name), listener),
    off: (name, listener) => child.off(nameOf(name), listener) } };
}

module.exports = { startLocalProcess };
