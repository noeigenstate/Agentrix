import { ErrorCode, RaftKVError } from '../errors.js';
import { DEFAULTS } from '../raft/constants.js';
import { SimNet } from '../net/sim-net.js';
import { SimDisk } from '../storage/sim-disk.js';
import { SimClock } from '../util/clock.js';
import { keyInRange } from '../util/encoding.js';
import { createPrng } from '../util/prng.js';
import { KvClient } from '../client/kv-client.js';
import { TxnClient } from '../client/txn-client.js';
import { NodeHost } from './node-host.js';

function defaultGroups(nodeIds) {
  const shard = { shardId: 0, groupId: 'shard-0', startKey: '', endKey: null, peers: [...nodeIds], state: 'ACTIVE' };
  return { meta: [...nodeIds], shardMap: { epoch: 1, shards: [shard] } };
}

function notLeader(groupId, term = 0) {
  return new RaftKVError(ErrorCode.NOT_LEADER, `No online leader for ${groupId}`, { groupId, leaderId: null, leaderAddr: null, term });
}

export class SimCluster {
  #rootPrng;
  #waiters = [];
  #counters = new Map();
  #settings;

  constructor({ seed = 1, nodeIds = ['n1', 'n2', 'n3'], groups, network = {}, ...settings } = {}) {
    if (!Array.isArray(nodeIds) || !nodeIds.length || new Set(nodeIds).size !== nodeIds.length) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'nodeIds must be a nonempty list of unique IDs');
    }
    this.seed = seed;
    this.#rootPrng = createPrng(seed);
    this.#settings = settings;
    this.options = { ...DEFAULTS, ...settings };
    this.groups = JSON.parse(JSON.stringify(groups ?? defaultGroups(nodeIds)));
    this.clock = new SimClock();
    this.net = new SimNet({ clock: this.clock, prng: createPrng(this.#nextSeed()), ...network });
    this.hosts = new Map();
    this.disks = new Map();
    for (const nodeId of nodeIds) this.#startHost(nodeId);
  }

  #nextSeed() {
    return this.#rootPrng.nextInt(0, 0x100000000);
  }

  #startHost(nodeId) {
    if (!this.disks.has(nodeId)) this.disks.set(nodeId, new SimDisk());
    const peers = Object.fromEntries([...this.disks.keys()].map(id => [id, id]));
    const host = new NodeHost({
      ...this.#settings,
      nodeId,
      disk: this.disks.get(nodeId),
      transport: this.net,
      clock: this.clock,
      prng: createPrng(this.#nextSeed()),
      peers,
      groups: this.groups,
    });
    this.hosts.set(nodeId, host);
    return host;
  }

  host(nodeId) {
    const host = this.hosts.get(nodeId);
    if (!host) throw new RaftKVError(ErrorCode.NOT_FOUND, `Node ${String(nodeId)} is not online`);
    return host;
  }

  node(nodeId, groupId = 'shard-0') {
    return this.host(nodeId).getGroup(groupId);
  }

  #replicas(groupId) {
    return [...this.hosts.keys()].sort().map(id => this.hosts.get(id).groups.get(groupId)).filter(Boolean);
  }

  leader(groupId = 'shard-0') {
    let best = null;
    for (const node of this.#replicas(groupId)) {
      if (node.isLeader() && (!best || node.currentTerm > best.currentTerm)) best = node;
    }
    return best;
  }

  #leaderHost(groupId) {
    const leader = this.leader(groupId);
    if (!leader) throw notLeader(groupId, Math.max(0, ...this.#replicas(groupId).map(node => node.currentTerm)));
    return this.host(leader.nodeId);
  }

  getShardMap() {
    const leader = this.leader('meta');
    if (leader) return this.host(leader.nodeId).getShardMap();
    let best = null;
    for (const id of [...this.hosts.keys()].sort()) {
      const map = this.hosts.get(id).getShardMap();
      if (!best || map.epoch > best.epoch) best = map;
    }
    return best ?? JSON.parse(JSON.stringify(this.groups.shardMap));
  }

  tick() {
    this.clock.advance();
    this.net.tick();
    for (const id of [...this.hosts.keys()].sort()) this.hosts.get(id)?.tick();
    const now = this.clock.now();
    const due = this.#waiters.filter(waiter => waiter.target <= now);
    this.#waiters = this.#waiters.filter(waiter => waiter.target > now);
    for (const waiter of due) waiter.resolve();
  }

  waitTicks(n = 1) {
    const target = this.clock.now() + n;
    if (n <= 0) return Promise.resolve();
    return new Promise(resolve => this.#waiters.push({ target, resolve }));
  }

  async runUntil(pred, maxTicks = 1000) {
    if (pred()) return true;
    for (let i = 0; i < maxTicks; i++) {
      this.tick();
      await new Promise(resolve => setImmediate(resolve));
      if (pred()) return true;
    }
    return false;
  }

  crash(nodeId, opts = {}) {
    const host = this.host(nodeId);
    host.stop();
    this.hosts.delete(nodeId);
    this.disks.get(nodeId).crash(opts);
  }

  restart(nodeId) {
    if (this.hosts.has(nodeId)) throw new RaftKVError(ErrorCode.ALREADY_EXISTS, `Node ${nodeId} is already online`);
    if (!this.disks.has(nodeId)) throw new RaftKVError(ErrorCode.NOT_FOUND, `Node ${String(nodeId)} is unknown`);
    return this.#startHost(nodeId);
  }

  stop() {
    for (const id of [...this.hosts.keys()].sort()) this.hosts.get(id).stop();
    this.hosts.clear();
  }

  nextId(kind) {
    const count = (this.#counters.get(kind) ?? 0) + 1;
    this.#counters.set(kind, count);
    return `${kind}-${count}`;
  }

  client({ clientId, maxRetries } = {}) {
    return new KvClient({ cluster: this, clientId, maxRetries });
  }

  txnClient({ maxRetries } = {}) {
    return new TxnClient({ cluster: this, maxRetries });
  }

  async request(groupId, req) {
    return this.#leaderHost(groupId).handleKv(groupId, req);
  }

  async runTransaction(ops, { txnId, ts, attempt = 0 } = {}) {
    if (!Array.isArray(ops) || !ops.length || ops.some(op => typeof op?.key !== 'string' || !op.key)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'ops must be a nonempty list of keyed operations');
    }
    const minKey = ops.map(op => op.key).reduce((a, b) => (b < a ? b : a));
    const map = this.getShardMap();
    const shard = map.shards.find(item => item.state !== 'MIGRATING_IN' && keyInRange(minKey, item.startKey, item.endKey));
    if (!shard) {
      throw new RaftKVError(ErrorCode.SHARD_MIGRATING, `No serving shard for ${minKey}`, { shardId: null, groupId: null, epoch: map.epoch });
    }
    return this.#leaderHost(shard.groupId).coordinator.run(ops, { txnId, ts, attempt });
  }

  async splitShard(args) {
    return this.#leaderHost('meta').splitter.splitShard(args);
  }

  async addNode(args = {}) {
    if (typeof args.nodeId === 'string' && args.nodeId && !this.disks.has(args.nodeId)) this.#startHost(args.nodeId);
    return this.#leaderHost(args.groupId).membership.addNode(args);
  }

  async promoteLearner(args = {}) {
    return this.#leaderHost(args.groupId).membership.promoteLearner(args);
  }

  async removeNode(args = {}) {
    return this.#leaderHost(args.groupId).membership.removeNode(args);
  }

  async transferLeadership(args = {}) {
    return this.#leaderHost(args.groupId).transferLeadership(args);
  }
}
