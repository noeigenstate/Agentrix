// Real-process raftkv cluster for hidden acceptance: dynamic local ports, one temp data dir per node,
// READY-line start-up detection, SIGKILL crashes and the CLI/HTTP surface from docs/SPEC.md only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const BIN = path.join(ROOT, 'bin', 'raftkv.js');

const READY_TIMEOUT_MS = 10000;
const CLI_TIMEOUT_MS = 15000;
const HTTP_TIMEOUT_MS = 3000;
const MAX_CAPTURE = 64 * 1024;

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function capture(previous, chunk) {
  const next = previous + chunk;
  return next.length > MAX_CAPTURE ? next.slice(-MAX_CAPTURE) : next;
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function exited(child) {
  if (hasExited(child)) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

function listenOnce(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => (server.listening ? server.close(() => resolve()) : resolve()));
}

// Holds every probe socket open until all ports are known, so one call never returns the same port twice.
export async function allocatePorts(count) {
  const servers = [];
  try {
    const ports = [];
    for (let i = 0; i < count; i += 1) {
      const server = net.createServer();
      servers.push(server);
      ports.push(await listenOnce(server));
    }
    return ports;
  } finally {
    await Promise.all(servers.map(closeServer));
  }
}

// Polls pred (sync or async) until it returns a truthy value; a throwing pred counts as "not yet".
export async function waitFor(pred, timeoutMs = 10000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await pred();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms${lastError ? `: ${lastError.message}` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function splitAddr(addr) {
  const index = addr.lastIndexOf(':');
  return { host: addr.slice(0, index), port: Number(addr.slice(index + 1)) };
}

// One JSON request without connection pooling; resolves null on any network failure.
export function httpJson(httpAddr, method, pathname, body, timeoutMs = HTTP_TIMEOUT_MS) {
  const { host, port } = splitAddr(httpAddr);
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const headers = payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {};
  return new Promise((resolve) => {
    const req = http.request({ host, port, method, path: pathname, headers, agent: false, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text = capture(text, chunk); });
      res.on('end', () => resolve({ status: res.statusCode, json: parseJson(text) }));
      res.on('error', () => resolve(null));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    req.end(payload ?? undefined);
  });
}

// Runs `node bin/raftkv.js ...args`; json is the stdout line on success and the stderr line on failure.
export function runCli(args, { timeoutMs = CLI_TIMEOUT_MS, children = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children?.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout = capture(stdout, chunk); });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = capture(stderr, chunk); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      children?.delete(child);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      children?.delete(child);
      const text = (code === 0 ? stdout : stderr).trim();
      resolve({ code, stdout, stderr, json: parseJson(text) });
    });
  });
}

function waitReady(child, node) {
  return new Promise((resolve, reject) => {
    let pending = '';
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`${node.id} printed no READY line within ${READY_TIMEOUT_MS}ms: ${node.stderr}`));
    }, READY_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (settled) return;
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop();
      const line = lines.find((text) => text.startsWith('READY '));
      if (line) finish(null, parseJson(line.slice('READY '.length)));
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { node.stderr = capture(node.stderr, chunk); });
    child.once('exit', (code, signal) => finish(new Error(`${node.id} exited before READY (${code ?? signal}): ${node.stderr}`)));
    child.once('error', (error) => finish(error));
  });
}

class ProcCluster {
  constructor({ voters, nodes }) {
    this.voters = [...voters];
    this.nodes = nodes;
    this.cliChildren = new Set();
    this.groups = {
      meta: [...voters],
      shardMap: { epoch: 1, shards: [{ shardId: 0, groupId: 'shard-0', startKey: '', endKey: null, peers: [...voters], state: 'ACTIVE' }] },
    };
  }

  node(id) {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`unknown process node ${id}`);
    return node;
  }

  aliveIds() {
    return [...this.nodes.values()].filter((node) => node.child && !hasExited(node.child)).map((node) => node.id);
  }

  addressBook(field) {
    return Object.fromEntries([...this.nodes.values()].map((node) => [node.id, node[field]]));
  }

  async startNode(id) {
    const node = this.node(id);
    if (node.child && !hasExited(node.child)) throw new Error(`${id} is already running`);
    const args = [BIN, 'node-start', '--id', id, '--data-dir', node.dataDir, '--tcp', node.tcpAddr, '--http', node.httpAddr,
      '--peers', JSON.stringify(this.addressBook('tcpAddr')), '--http-peers', JSON.stringify(this.addressBook('httpAddr')),
      '--groups', JSON.stringify(this.groups)];
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    node.child = child;
    node.stderr = '';
    node.ready = await waitReady(child, node);
    return node.ready;
  }

  async startAll(ids = this.voters) {
    return Promise.all(ids.map((id) => this.startNode(id)));
  }

  async killNode(id) {
    const { child } = this.node(id);
    if (!child || hasExited(child)) return;
    const done = exited(child);
    child.kill('SIGKILL');
    await done;
  }

  runCli(args, options = {}) {
    return runCli(args, { ...options, children: this.cliChildren });
  }

  waitFor(pred, timeoutMs = 10000, intervalMs = 40) {
    return waitFor(pred, timeoutMs, intervalMs);
  }

  http(id, method, pathname, body) {
    return httpJson(this.node(id).httpAddr, method, pathname, body);
  }

  async groupStatus(id, groupId) {
    const res = await this.http(id, 'GET', `/admin/status?group=${encodeURIComponent(groupId)}`);
    if (res?.status !== 200 || !Array.isArray(res.json?.groups)) return null;
    return res.json.groups.find((group) => group.groupId === groupId) ?? null;
  }

  // Highest-term live node that reports itself LEADER of groupId, or null.
  async findLeader(groupId, exclude = []) {
    let best = null;
    for (const id of this.aliveIds()) {
      if (exclude.includes(id)) continue;
      const status = await this.groupStatus(id, groupId);
      if (status?.role === 'LEADER' && (!best || status.term > best.term)) best = { id, term: status.term };
    }
    return best?.id ?? null;
  }

  waitLeader(groupId, { exclude = [], timeoutMs = 10000 } = {}) {
    return this.waitFor(() => this.findLeader(groupId, exclude), timeoutMs);
  }

  async cleanup() {
    const children = [...this.cliChildren, ...[...this.nodes.values()].map((node) => node.child).filter(Boolean)];
    await Promise.all(children.map(async (child) => {
      if (hasExited(child)) return;
      const done = exited(child);
      try {
        process.kill(child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      await done;
    }));
    for (const node of this.nodes.values()) {
      fs.rmSync(node.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

// voters form meta and shard-0; spares get ports and data dirs and join later through add-node.
export async function createProcCluster({ voters = ['n1', 'n2', 'n3'], spares = [] } = {}) {
  const ids = [...voters, ...spares];
  const ports = await allocatePorts(ids.length * 2);
  const nodes = new Map();
  ids.forEach((id, i) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'raftkv-proc-'));
    const tcpAddr = `127.0.0.1:${ports[i * 2]}`;
    const httpAddr = `127.0.0.1:${ports[i * 2 + 1]}`;
    nodes.set(id, { id, tcpAddr, httpAddr, dataDir, child: null, ready: null, stderr: '' });
  });
  return new ProcCluster({ voters, nodes });
}
