// Shared helpers of the stricter acceptance: driving a simulated cluster, wire frames, and one real raftkv process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSimCluster, RaftKVError } from '../src/index.js';

export const G = 'shard-0', H = 'shard-1', NODES = ['n1', 'n2', 'n3'];
const BIN = fileURLToPath(new URL('../bin/raftkv.js', import.meta.url));

// ---- Simulated cluster -----------------------------------------------------------------------------------------------

export async function sim(options, body) {
  const cluster = createSimCluster(options);
  try { return await body(cluster); } finally { cluster.stop(); }
}

// Two data groups from the start: shard-0 holds keys below `border`, shard-1 the rest.
export function twoShards(border = 'm') {
  const shard = (shardId, startKey, endKey) => ({ shardId, groupId: `shard-${shardId}`, startKey, endKey, peers: NODES, state: 'ACTIVE' });
  return { groups: { meta: NODES, shardMap: { epoch: 1, shards: [shard(0, '', border), shard(1, border, null)] } } };
}

export function track(start) {
  const box = { done: false, ok: false };
  Promise.resolve().then(start).then(value => Object.assign(box, { done: true, ok: true, value }), error => Object.assign(box, { done: true, error }));
  return box;
}

export async function until(cluster, pred, maxTicks, label) {
  assert.ok(await cluster.runUntil(pred, maxTicks), `${label} within ${maxTicks} ticks`);
}

export const advance = (cluster, ticks) => cluster.runUntil(() => false, ticks);

export async function settled(cluster, start, maxTicks = 1000) {
  const box = track(start);
  await until(cluster, () => box.done, maxTicks, 'the request settles');
  return box;
}

export async function done(cluster, start, maxTicks) {
  const box = await settled(cluster, start, maxTicks);
  if (!box.ok) throw box.error;
  return box.value;
}

export function assertCode(error, ...codes) {
  assert.ok(error instanceof RaftKVError, `expected ${codes}, got ${error?.stack ?? error}`);
  assert.ok(codes.includes(error.code), `expected ${codes}, got ${error.code}: ${error.message}`);
  return error;
}

export async function refused(cluster, start, codes, maxTicks) {
  const box = await settled(cluster, start, maxTicks);
  assert.equal(box.ok, false, `expected ${codes}, got ${JSON.stringify(box.value)}`);
  return assertCode(box.error, ...[codes].flat());
}

export const replicas = (cluster, group = G) => [...cluster.hosts.values()].map(host => host.groups.get(group)).filter(Boolean);

// A leader that committed in its own term, with every online replica up to date.
export async function stable(cluster, ...groups) {
  for (const group of groups.length ? groups : [G]) {
    await until(cluster, () => {
      const leader = cluster.leader(group);
      if (!leader || leader.commitIndex !== leader.log.lastIndex() || leader.log.termAt(leader.commitIndex) !== leader.currentTerm) return false;
      return replicas(cluster, group).every(node => node.log.lastIndex() === leader.log.lastIndex() && node.lastApplied === leader.commitIndex);
    }, 1500, `${group} settles`);
  }
  return cluster.leader(groups[0] ?? G);
}

export const follower = (cluster, group = G) => [...cluster.hosts.keys()].find(id => id !== cluster.leader(group).nodeId);

export async function fill(cluster, prefix, count, value = 'v', clientId = `${prefix}-client`) {
  const client = cluster.client({ clientId, maxRetries: 100 });
  await done(cluster, async () => { for (let i = 0; i < count; i += 1) await client.put(`${prefix}${i}`, `${value}${i}`); }, 6000);
  return client;
}

export async function powerCut(cluster, ids = [...cluster.hosts.keys()]) {
  for (const id of ids) cluster.crash(id);
  for (const id of ids) cluster.restart(id);
}

export const locks = (cluster, groups = [G, H]) => groups.flatMap(group => replicas(cluster, group))
  .reduce((sum, node) => sum + node.sm.locks.snapshot().length, 0);

// ---- Transactions held open by hand ----------------------------------------------------------------------------------

// Leaves `key` of shard-1 locked by a prepared participant whose coordinator in shard-0 stays undecided.
export async function holdLock(cluster, { txnId = 'holder', ts = 50, key = 'x', value = 'staged' } = {}) {
  const tx = { txnId, ts, attempt: 0 }, ops = [{ type: 'PUT', key, value }], { epoch } = cluster.getShardMap();
  const deadline = cluster.host('n1').now() + 1_000_000;
  const init = await done(cluster, () => cluster.leader(G).propose({ type: 'TXN_INIT', ...tx, ops, epoch, participants: [H], deadline }));
  assert.equal(init.status, 'INIT');
  const host = cluster.host(cluster.leader(H).nodeId);
  const prepared = await done(cluster, () => host.participant.prepare(H, { ...tx, coordinatorGroupId: G, epoch, ops }));
  assert.equal(prepared.status, 'PREPARED');
  await stable(cluster, G, H);
  return tx;
}

export const decide = (cluster, tx, type = 'TXN_COMMIT') => done(cluster, () => cluster.leader(G).propose({ type, ...tx }));

// ---- Wire frames -----------------------------------------------------------------------------------------------------

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function frame(message) {
  const payload = Buffer.from(JSON.stringify(message)), head = Buffer.alloc(8);
  head.writeUInt32BE(payload.length, 0);
  head.writeUInt32BE(crc32(payload), 4);
  return Buffer.concat([head, payload]);
}

// The start of every frame in `bytes`, checked on the way.
export function frames(bytes) {
  const found = [];
  for (let at = 0; at + 8 <= bytes.length;) {
    const end = at + 8 + bytes.readUInt32BE(at);
    if (end > bytes.length) break;
    const payload = bytes.subarray(at + 8, end);
    assert.equal(crc32(payload), bytes.readUInt32BE(at + 4), `CRC of the frame at ${at}`);
    found.push({ at, end, message: JSON.parse(payload.toString('utf8')) });
    at = end;
  }
  return found;
}

// ---- One real process ------------------------------------------------------------------------------------------------

async function freePorts(count) {
  const servers = [];
  for (let i = 0; i < count; i += 1) {
    const server = net.createServer();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    servers.push(server);
  }
  const ports = servers.map(server => server.address().port);
  await Promise.all(servers.map(server => new Promise(resolve => { server.close(resolve); })));
  return ports;
}

export async function poll(check, label, timeoutMs = 15_000) {
  for (const end = Date.now() + timeoutMs; ;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, `${label} within ${timeoutMs} ms`);
    await new Promise(resolve => { setTimeout(resolve, 25); });
  }
}

// Runs the raftkv program to its end.
export function run(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [], err = [], timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.once('error', reject);
    child.once('close', code => { clearTimeout(timer); resolve({ code, out: Buffer.concat(out).toString(), err: Buffer.concat(err).toString() }); });
  });
}

// A raw HTTP request; `body` is sent as it is. Resolves { status, json }.
export function call(address, method, target, body) {
  const [host, port] = address.split(':');
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: target, agent: false, timeout: 10_000,
      headers: body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); } });
    });
    req.once('timeout', () => req.destroy(new Error(`no answer to ${method} ${target}`)));
    req.once('error', reject);
    req.end(body);
  });
}

// One node n1 that carries both groups alone; `n2` is only a known address. Ends with the test.
export async function realNode(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raftkv-strict-')), dir = path.join(root, 'data');
  const [tcp, web, other] = (await freePorts(3)).map(port => `127.0.0.1:${port}`);
  const shardMap = { epoch: 1, shards: [{ shardId: 0, groupId: G, startKey: '', endKey: null, peers: ['n1'], state: 'ACTIVE' }] };
  const args = ['node-start', '--id', 'n1', '--data-dir', dir, '--tcp', tcp, '--http', web, '--peers', JSON.stringify({ n1: tcp, n2: other }),
    '--http-peers', JSON.stringify({ n1: web }), '--groups', JSON.stringify({ meta: ['n1'], shardMap })];
  let child = null;
  const node = { dir, tcp, http: web, other, args };
  node.kill = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = new Promise(resolve => { child.once('exit', resolve); });
    child.kill('SIGKILL');
    await exit;
  };
  node.start = async () => {
    child = spawn(process.execPath, [BIN, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    await poll(() => { assert.equal(child.exitCode, null, err); return /^READY \{.*\}\r?\n/.test(out); }, 'READY');
    await poll(async () => (await call(web, 'GET', '/admin/status')).json.groups.every(group => group.role === 'LEADER'), 'leadership');
  };
  t.after(async () => { await node.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
  await node.start();
  return node;
}
