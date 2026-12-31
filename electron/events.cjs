const net = require('node:net');
const { randomUUID, randomBytes } = require('node:crypto');
const { readEnvelope } = require('./features/agents/dispatch-events.cjs');

// A Unix socket path holds at most 104 bytes on macOS, and the per-user temporary folder there is already about 50.
function socketAddress(name, folder = require('node:os').tmpdir()) {
  const address = require('node:path').posix.join(folder, `${name}.sock`);
  return Buffer.byteLength(address) <= 100 ? address : `/tmp/${name}.sock`;
}

// A per-launch local pipe; the renderer never receives session credentials.
async function createEventServer(onEvent, { dispatchControl } = {}) {
  const name = process.platform === 'win32' ? `agentrix-${randomUUID()}` : `pg-${randomBytes(12).toString('hex')}`;
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : socketAddress(name);
  const connections = new Set();
  const server = net.createServer(socket => {
    connections.add(socket);
    socket.setEncoding('utf8');
    let buffer = '', handled = false;
    socket.on('data', data => {
      if (handled) return;
      buffer += data;
      if (Buffer.byteLength(buffer) > 65536) return socket.destroy();
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      try {
        const event = JSON.parse(buffer.slice(0, newline));
        if (event?.type === 'dispatch-control-connect' && dispatchControl) {
          socket.removeAllListeners('data');
          dispatchControl.accept(socket, { ...event, type: 'register' });
          return;
        }
        const { value } = readEnvelope(event, { channel: 'local event pipe' });
        if (typeof value.projectId === 'string' && typeof value.sessionKey === 'string' && typeof value.type === 'string') onEvent(value);
      } catch { /* Invalid messages never affect a terminal. */ }
      // A sender still silent may only be busy: hanging up on it loses its event, and it closes the pipe itself when it gives up or ends.
      socket.setTimeout(1500, () => socket.destroy());
      socket.end();
    });
    socket.on('error', () => {});
    socket.on('close', () => connections.delete(socket));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(address, resolve); });
  let closing;
  return { name, address, close() {
    return closing ||= new Promise(resolve => {
      server.close(() => resolve());
      for (const socket of connections) socket.destroy();
    });
  } };
}

module.exports = { createEventServer, socketAddress };
