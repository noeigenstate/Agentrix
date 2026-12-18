const path = require('node:path');
const { Duplex } = require('node:stream');
const { ROLE_HIDDEN } = require('../agent-projection/env.cjs');
const { decodeWorkerBytes } = require('./worker-bytes.cjs');

// Bytes of one control-data message to the worker: their base64 stays under the worker's line limit (MAX_MESSAGE, 2 MiB).
const CHUNK = 1024 * 1024;
// A path on the server, in its own form (POSIX on every server Agentrix runs on).
const serverPath = value => typeof value === 'string' && (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) && value.length <= 4096 && !value.includes('\0');

// A role helper on an SSH server reaches this computer's role control through the project's worker: each connection it makes to
// the worker's control socket comes over the pane's channel (control-open with its registration and the channel's role tools,
// control-data, control-close) and is one stream here, handed to the dispatch control server (`accept`) with what binds it: the
// channel that carried it. A stream ends with its connection, and every stream of a channel ends with the channel.
function createControlTunnels({ accept, createProcess }) {
  const carried = new WeakMap();
  function streamsOf(connection) {
    let streams = carried.get(connection);
    if (!streams) {
      streams = new Map(); carried.set(connection, streams);
      connection.events.once('exit', () => { for (const stream of [...streams.values()]) stream.destroy(); });
    }
    return streams;
  }
  function open(connection, id, registration, roleTools) {
    const streams = streamsOf(connection);
    let ended = false, timer, timeoutMs = 0;
    const stream = new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        try {
          for (let at = 0; at < chunk.length; at += CHUNK) {
            connection.send({ op: 'control-data', connection: id, data: chunk.subarray(at, at + CHUNK).toString('base64') });
          }
          done();
        } catch (error) { done(error); }
      },
      final(done) { done(); stream.destroy(); },
      destroy(error, done) {
        clearTimeout(timer); streams.delete(id);
        if (!ended) { ended = true; try { connection.send({ op: 'control-close', connection: id }); } catch { } }
        done(error);
      },
    });
    // The control server's timers, as a socket's: an idle stream says 'timeout' once.
    const arm = () => {
      clearTimeout(timer);
      if (timeoutMs) { timer = setTimeout(() => stream.emit('timeout'), timeoutMs); timer.unref?.(); }
    };
    stream.setTimeout = (ms, callback) => { timeoutMs = ms; if (callback) stream.once('timeout', callback); arm(); return stream; };
    stream.receive = data => { arm(); stream.push(data); };
    stream.closeCarried = () => { ended = true; stream.push(null); stream.destroy(); };
    streams.set(id, stream);
    accept(stream, registration, { connection, channel: roleChannel(connection, roleTools, createProcess) });
  }
  return {
    receive(message, connection) {
      const id = message.connection;
      if (!Number.isSafeInteger(id) || id <= 0) return;
      const stream = carried.get(connection)?.get(id);
      if (message.type === 'control-open') {
        const { register, roleTools } = message;
        const valid = !stream && !connection.closed && register && typeof register === 'object' && register.type === 'register' && register.leadControl !== true
          && roleTools && ['command', 'script', 'path'].every(key => key === 'path' ? typeof roleTools.path === 'string' && roleTools.path.length <= 65536 : serverPath(roleTools[key]));
        if (!valid) { try { connection.send({ op: 'control-close', connection: id }); } catch { } return; }
        open(connection, id, register, roleTools);
      } else if (message.type === 'control-data' && stream) {
        const bytes = decodeWorkerBytes(message.data);
        if (bytes) stream.receive(bytes); else stream.destroy();
      } else if (message.type === 'control-close') stream?.closeCarried();
    },
  };
}

// What a Claude role's session on this computer runs its CLI on: the channel that carried its request, with the role's result
// server made of the channel's own role tools (the server's Node and helper). `open` answers the session's launch (claude-sdk
// remote.cjs openRemote) in the role's folder there, on the server's environment without what a role never holds (ROLE_HIDDEN,
// which the worker applies); closing it ends the role's own processes, never the pane's channel.
function roleChannel(connection, roleTools, createProcess) {
  return {
    roleServer: (runId, folder) => ({ command: roleTools.command, args: [roleTools.script, 'mcp-role', runId, folder],
      env: { AGENTRIX_REMOTE_ROLE_TOOLS: '1', PATH: roleTools.path } }),
    // Where each of the server's absolute paths really leads there, for the role's edit check (claude-sdk/policy.cjs).
    realPaths: async paths => (await connection.request('real-paths', { paths }, { timeout: 10000 }))?.paths ?? [],
    async open(spec, { signal } = {}) {
      if (connection.closed) throw new Error('SSH 连接已断开，请重新连接。');
      const children = new Set();
      let closed = false;
      const own = {
        events: connection.events, link: connection.link, get closed() { return closed || connection.closed; },
        request: (op, data, options) => connection.request(op, data, options),
        close() { if (closed) return; closed = true; for (const child of [...children]) child.kill(); },
      };
      signal?.addEventListener('abort', () => own.close(), { once: true });
      return { cwd: spec.cwd, context: spec.context, roleServer: spec.roleServer, connection: own,
        spawn: options => {
          if (own.closed) throw new Error('会话已停止。');
          const child = createProcess(own, { ...options, hidden: ROLE_HIDDEN.map(rule => rule.source) }, spec.cwd);
          children.add(child); child.once('exit', () => children.delete(child));
          return child;
        } };
    },
  };
}

module.exports = { createControlTunnels };
