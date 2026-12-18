const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { CHUNK_BYTES, decodeWorkerBytes } = require('./worker-bytes.cjs');

// A ChildProcess-shaped byte transport. Remote PIDs never enter local kill APIs.
function createRemoteProcess(connection, { protocol, timeoutMessage, openOptions }) {
  const child = new EventEmitter(), processId = randomUUID();
  child.on('error', () => {});
  child.remote = true; child.exitCode = null; child.signalCode = null; child.killed = false;
  child.remoteScope = connection.link?.key || null;
  // The channel the process runs on, for the reads that belong to its conversation there.
  child.channel = connection;
  child.dispose = () => connection.close();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  let ended = false;
  const finish = code => {
    if (ended) return;
    ended = true; child.exitCode = code;
    connection.events.off(`${protocol}-process`, receive); connection.events.off('exit', disconnected);
    child.stdout.end(); child.stderr.end(); child.emit('exit', code, null); child.emit('close', code, null);
  };
  const receive = message => {
    if (message.processId !== processId) return;
    if (message.type === `${protocol}-exit`) return finish(message.code);
    const bytes = decodeWorkerBytes(message.data);
    if (!bytes) { child.kill(); return finish(255); }
    (message.stream === 'stderr' ? child.stderr : child.stdout).write(bytes);
  };
  const disconnected = () => finish(255);
  connection.events.on(`${protocol}-process`, receive); connection.events.on('exit', disconnected);
  const request = (op, fields, options) => connection.request(`${protocol}-${op}`, { processId, ...fields }, options);
  // The login-shell lookup runs before the provider handshake.
  const opened = child.opened = request('open', openOptions, { timeout: 30000, timeoutMessage });
  child.stdin = new Writable({
    write(chunk, _encoding, done) {
      void opened.then(async () => {
        for (let at = 0; at < chunk.length; at += CHUNK_BYTES) await request('input', {
          data: chunk.subarray(at, at + CHUNK_BYTES).toString('base64'),
        });
      }).then(() => done(), done);
    },
    final(done) { void opened.then(() => request('eof')).then(() => done(), done); },
  });
  // A write or end can fail before its reader is attached (a pane closed right after the start): the channel's end ends the process.
  child.stdin.on('error', () => {});
  void opened.catch(error => { if (!ended) { child.emit('error', error); finish(1); } });
  child.stop = () => opened.then(() => request('close'));
  child.kill = () => { child.killed = true; void child.stop().catch(() => finish(255)); return true; };
  return child;
}
function createRemoteCodexProcess(connection) {
  return createRemoteProcess(connection, { protocol: 'codex', timeoutMessage: '远端启动 Codex 超时，请重试。' });
}
function createRemoteAgyProcess(connection, options) {
  return createRemoteProcess(connection, { protocol: 'agy', timeoutMessage: '远端启动 Google Antigravity CLI（agy）超时，请重试。', openOptions: options });
}
// The Agent SDK's own switches for the server's Claude Code. Every other variable of this computer stays here: the server's
// Claude Code runs on the server's environment and sign-in, never on this computer's key, route or paths.
const CLAUDE_SWITCH = /^CLAUDE_(?:CODE|AGENT_SDK)_[A-Z0-9_]{1,100}$/;
const CLAUDE_CREDENTIAL = /^CLAUDE_CODE_(?:OAUTH|API_KEY|AUTH|SESSION_ACCESS_TOKEN|USE_)/;
// The Agent SDK's spawn seam over the channel: the worker starts the server's checked Claude Code in the project folder with
// these arguments. The SDK's command and folder name this computer's view of it and are not sent; a role names its own folder on
// the server (`folder`), which the worker holds inside the project, and the expressions of the variables its process runs without
// (`hidden`, agent-projection ROLE_HIDDEN).
function createRemoteClaudeProcess(connection, { args, env, hidden }, folder) {
  const switches = Object.fromEntries(Object.entries(env).filter(([name, value]) => CLAUDE_SWITCH.test(name)
    && !CLAUDE_CREDENTIAL.test(name) && typeof value === 'string'));
  return createRemoteProcess(connection, { protocol: 'claude', timeoutMessage: '远端启动 Claude Code 超时，请重试。', openOptions: { args, env: switches, ...(folder && { cwd: folder, hidden }) } });
}
module.exports = { createRemoteCodexProcess, createRemoteAgyProcess, createRemoteClaudeProcess };
