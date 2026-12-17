import net from 'node:net';
import { ErrorCode, RaftKVError } from '../errors.js';
import { decodeMessage, encodeMessage } from '../rpc/codec.js';
import { Transport } from './transport.js';

export function parseAddr(addr) {
  const at = typeof addr === 'string' ? addr.lastIndexOf(':') : -1;
  const port = at > 0 ? Number(addr.slice(at + 1)) : NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, `Invalid address ${String(addr)}`);
  }
  return { host: addr.slice(0, at).replace(/^\[(.*)\]$/, '$1'), port };
}

export class TcpTransport extends Transport {
  #server = null;
  #sockets = new Set();
  #outbound = new Map();
  #closed = false;

  constructor({ nodeId, tcpAddr, peers = {} }) {
    super();
    parseAddr(tcpAddr);
    this.nodeId = nodeId;
    this.tcpAddr = tcpAddr;
    this.peers = { ...peers };
  }

  listen() {
    const { host, port } = parseAddr(this.tcpAddr);
    return new Promise((resolve, reject) => {
      const server = net.createServer(socket => this.#track(socket));
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        server.on('error', () => {});
        this.#server = server;
        this.tcpAddr = `${host.includes(':') ? `[${host}]` : host}:${server.address().port}`;
        resolve(this.tcpAddr);
      });
    });
  }

  #track(socket) {
    if (this.#closed) {
      socket.destroy();
      return;
    }
    this.#sockets.add(socket);
    socket.setNoDelay(true);
    let buffered = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      buffered = this.#drain(socket, buffered);
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      buffered = Buffer.alloc(0);
      this.#sockets.delete(socket);
    });
  }

  #drain(socket, buffered) {
    let offset = 0;
    try {
      for (let frame = decodeMessage(buffered, 0); frame; frame = decodeMessage(buffered, offset)) {
        offset = frame.nextOffset;
        if (!this.#closed && frame.message.to === this.nodeId) this.deliver(frame.message);
      }
    } catch {
      socket.destroy();
      return Buffer.alloc(0);
    }
    return offset ? buffered.subarray(offset) : buffered;
  }

  #connection(nodeId) {
    const addr = this.peers[nodeId];
    const current = this.#outbound.get(nodeId);
    if (current && current.addr === addr && !current.socket.destroyed) return current.socket;
    if (current) current.socket.destroy();
    if (!addr) return null;
    const { host, port } = parseAddr(addr);
    const socket = net.connect({ host, port });
    this.#outbound.set(nodeId, { addr, socket });
    socket.on('close', () => {
      if (this.#outbound.get(nodeId)?.socket === socket) this.#outbound.delete(nodeId);
    });
    this.#track(socket);
    return socket;
  }

  send(msg) {
    const frame = encodeMessage(msg);
    if (this.#closed) return;
    if (msg.to === this.nodeId) {
      setImmediate(() => {
        if (!this.#closed) this.deliver(decodeMessage(frame).message);
      });
      return;
    }
    this.#connection(msg.to)?.write(frame);
  }

  setPeer(nodeId, addr) {
    if (addr === undefined || addr === null) {
      delete this.peers[nodeId];
    } else {
      parseAddr(addr);
      this.peers[nodeId] = addr;
    }
    const current = this.#outbound.get(nodeId);
    if (current && current.addr !== addr) current.socket.destroy();
  }

  close() {
    this.#closed = true;
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    this.#outbound.clear();
    const server = this.#server;
    this.#server = null;
    if (!server) return Promise.resolve();
    return new Promise(resolve => server.close(() => resolve()));
  }
}
