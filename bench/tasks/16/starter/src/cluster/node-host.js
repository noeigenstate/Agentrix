import { ErrorCode, RaftKVError } from '../errors.js';
import { DEFAULTS } from '../raft/constants.js';
import { RaftNode } from '../raft/node.js';
import { RpcDispatcher } from '../rpc/dispatcher.js';
import { RpcType, isRaftMessage } from '../rpc/types.js';
import { KvStateMachine } from '../sm/kv-state-machine.js';
import { MetaStateMachine } from '../sm/meta-state-machine.js';
import { MembershipManager } from '../membership/manager.js';
import { ShardRouter } from '../shard/router.js';
import { ShardSplitter } from '../shard/splitter.js';
import { ShardMigrator } from '../shard/migrator.js';
import { TxnParticipant } from '../txn/participant.js';
import { TxnCoordinator } from '../txn/coordinator.js';
import { TxnRecovery } from '../txn/recovery.js';

const META = 'meta';
const KV_TYPES = new Set(['GET', 'PUT', 'DEL']);
const BOOTSTRAP_TYPES = new Set([RpcType.AppendEntriesReq, RpcType.InstallSnapshotReq]);

function defaultGroups(nodeId, peers) {
  const ids = [...new Set([...Object.keys(peers), nodeId])].sort();
  const shard = { shardId: 0, groupId: 'shard-0', startKey: '', endKey: null, peers: ids, state: 'ACTIVE' };
  return { meta: ids, shardMap: { epoch: 1, shards: [shard] } };
}

function fillSettings(settings) {
  const options = { ...DEFAULTS };
  for (const [key, value] of Object.entries(settings)) {
    if (value !== undefined) options[key] = value;
  }
  return options;
}

export class NodeHost {
  #waiters = [];
  #stopped = false;
  #routeEpoch = -1;

  constructor({ nodeId, disk, transport, clock, prng, peers = {}, httpPeers = {}, groups, tickMs = 1, ...settings }) {
    if (typeof nodeId !== 'string' || !nodeId || !disk || !transport || !clock || !prng) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid node host options');
    }
    Object.assign(this, { nodeId, disk, transport, clock, prng, tickMs });
    this.peers = { ...peers };
    this.httpPeers = { ...httpPeers };
    this.options = fillSettings(settings);
    this.initialGroups = JSON.parse(JSON.stringify(groups ?? defaultGroups(nodeId, this.peers)));
    this.groups = new Map();
    this.dispatcher = new RpcDispatcher({ nodeId, transport, handle: msg => this.handle(msg), now: () => this.now() });
    this.router = new ShardRouter({ getShardMap: () => this.getShardMap() });
    for (const [id, addr] of Object.entries(this.peers)) transport.setPeer(id, addr);
    this.#restoreGroups();
    this.membership = new MembershipManager({ host: this });
    this.splitter = new ShardSplitter({ host: this });
    this.migrator = new ShardMigrator({ host: this });
    this.participant = new TxnParticipant({ host: this });
    this.coordinator = new TxnCoordinator({ host: this });
    this.recovery = new TxnRecovery({ host: this });
    transport.register(nodeId, msg => this.dispatcher.receive(msg));
  }

  #restoreGroups() {
    const { meta, shardMap } = this.initialGroups;
    this.ensureGroup(META, meta);
    for (const shard of shardMap.shards) this.ensureGroup(shard.groupId, shard.peers);
    const onDisk = new Set(this.disk.list().map(rel => rel.split('/')[0]));
    for (const groupId of [...onDisk].sort()) this.ensureGroup(groupId, this.#knownPeers(groupId));
    this.#discoverRoutes();
  }

  #knownPeers(groupId) {
    if (groupId === META) return [...this.initialGroups.meta];
    const shard = this.getShardMap().shards.find(item => item.groupId === groupId);
    return shard ? [...shard.peers] : [];
  }

  #discoverRoutes() {
    const map = this.getShardMap();
    if (map.epoch === this.#routeEpoch) return;
    this.#routeEpoch = map.epoch;
    for (const shard of map.shards) {
      if (shard.peers.includes(this.nodeId)) this.ensureGroup(shard.groupId, shard.peers);
    }
  }

  now() {
    return Math.floor(this.clock.now() / this.tickMs);
  }

  waitTicks(n = 1) {
    if (this.#stopped) return Promise.reject(new RaftKVError(ErrorCode.TIMEOUT, 'Node host stopped'));
    const target = this.now() + n;
    if (n <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => this.#waiters.push({ target, resolve, reject }));
  }

  ensureGroup(groupId, voters) {
    const existing = this.groups.get(groupId);
    if (existing) return existing;
    const shardMap = this.initialGroups.shardMap;
    const sm = groupId === META ? new MetaStateMachine({ shardMap: JSON.parse(JSON.stringify(shardMap)) }) : new KvStateMachine({ groupId });
    const node = new RaftNode({
      ...this.options,
      nodeId: this.nodeId,
      groupId,
      voters: [...voters],
      learners: [],
      disk: this.disk.namespace(groupId),
      prng: this.prng,
      send: msg => this.transport.send(msg),
      sm,
    });
    this.groups.set(groupId, node);
    return node;
  }

  getGroup(groupId) {
    const node = this.groups.get(groupId);
    if (!node) throw new RaftKVError(ErrorCode.NOT_FOUND, `Group ${String(groupId)} not found`);
    return node;
  }

  getShardMap() {
    const meta = this.groups.get(META);
    return meta ? meta.sm.shardMap.toJSON() : JSON.parse(JSON.stringify(this.initialGroups.shardMap));
  }

  tick() {
    if (this.#stopped) return;
    this.#syncAddresses();
    for (const groupId of [...this.groups.keys()].sort()) this.groups.get(groupId).tick();
    this.#discoverRoutes();
    this.dispatcher.tick();
    this.membership.tick();
    this.splitter.tick();
    this.recovery.tick();
    this.#wakeWaiters();
  }

  #syncAddresses() {
    for (const node of this.groups.values()) {
      for (const [id, entry] of Object.entries(node.config.addresses ?? {})) {
        if (entry?.addr && this.peers[id] !== entry.addr) {
          this.peers[id] = entry.addr;
          this.transport.setPeer(id, entry.addr);
        }
        if (entry?.httpAddr) this.httpPeers[id] = entry.httpAddr;
      }
    }
  }

  #wakeWaiters() {
    const now = this.now();
    const due = this.#waiters.filter(waiter => waiter.target <= now);
    this.#waiters = this.#waiters.filter(waiter => waiter.target > now);
    for (const waiter of due) waiter.resolve();
  }

  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    this.transport.unregister(this.nodeId);
    for (const node of this.groups.values()) node.stop();
    this.dispatcher.close();
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const waiter of waiters) waiter.reject(new RaftKVError(ErrorCode.TIMEOUT, 'Node host stopped'));
  }

  status(groupId) {
    const ids = groupId === undefined ? [...this.groups.keys()].sort() : [groupId];
    return { nodeId: this.nodeId, groups: ids.map(id => this.getGroup(id).status()), shardMap: this.getShardMap() };
  }

  leaderError(groupId) {
    const node = this.groups.get(groupId);
    const leaderId = node?.leaderId ?? null;
    const meta = { groupId, leaderId, leaderAddr: leaderId ? this.httpPeers[leaderId] ?? null : null, term: node?.currentTerm ?? 0 };
    return new RaftKVError(ErrorCode.NOT_LEADER, `Node ${this.nodeId} is not the leader of ${groupId}`, meta);
  }

  #leaderNode(groupId) {
    const node = this.getGroup(groupId);
    if (!node.isLeader()) throw this.leaderError(groupId);
    return node;
  }

  handle(msg) {
    if (this.#stopped) return undefined;
    if (isRaftMessage(msg.type)) return this.#stepRaft(msg);
    const { groupId, payload } = msg;
    const node = this.#leaderNode(groupId);
    switch (msg.type) {
      case RpcType.ReadIndexReq:
        return node.readIndex().then(readIndex => ({ term: node.currentTerm, readIndex }));
      case RpcType.MigrateChunkReq:
        return this.migrator.receive(groupId, payload);
      case RpcType.TxnPrepareReq:
        if (groupId === META) return node.propose({ type: 'TXN_TS', ...payload });
        return this.participant.prepare(groupId, payload);
      case RpcType.TxnCommitReq:
        return this.participant.commit(groupId, payload);
      case RpcType.TxnAbortReq:
        return this.participant.abort(groupId, payload);
      case RpcType.TxnQueryReq:
        return this.coordinator.query(groupId, payload);
      default:
        throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, `Unsupported request ${msg.type}`);
    }
  }

  #stepRaft(msg) {
    let node = this.groups.get(msg.groupId);
    if (!node && BOOTSTRAP_TYPES.has(msg.type)) node = this.ensureGroup(msg.groupId, this.#knownPeers(msg.groupId));
    if (node) node.step(msg);
    return undefined;
  }

  #enrich(groupId, err) {
    if (!(err instanceof RaftKVError)) return err;
    if (err.code === ErrorCode.STALE_EPOCH) {
      const shardMap = this.getShardMap();
      err.meta = { ...err.meta, shardMap: err.meta?.shardMap ?? shardMap, currentEpoch: err.meta?.currentEpoch ?? shardMap.epoch };
    } else if (err.code === ErrorCode.NOT_LEADER) {
      const local = groupId && this.groups.has(groupId) ? this.leaderError(groupId).meta : { groupId, leaderId: null, term: 0 };
      const meta = { ...local, ...err.meta };
      meta.leaderAddr = meta.leaderId ? this.httpPeers[meta.leaderId] ?? meta.leaderAddr ?? null : null;
      err.meta = meta;
    }
    return err;
  }

  async rpc(groupId, type, payload, timeoutTicks = this.options.requestTimeoutTicks) {
    const leaderId = this.groups.get(groupId)?.leaderId ?? null;
    const queue = leaderId ? [leaderId] : this.#rpcPeers(groupId);
    const tried = new Set();
    let lastError = null;
    while (queue.length) {
      const target = queue.shift();
      if (tried.has(target)) continue;
      tried.add(target);
      try {
        return await this.#rpcTo(target, groupId, type, payload, timeoutTicks);
      } catch (err) {
        lastError = this.#enrich(groupId, err);
        if (lastError?.code !== ErrorCode.NOT_LEADER) throw lastError;
        if (lastError.meta.leaderId) queue.unshift(lastError.meta.leaderId);
      }
    }
    throw lastError ?? this.leaderError(groupId);
  }

  #rpcPeers(groupId) {
    const node = this.groups.get(groupId);
    const peers = node ? node.config.members() : this.#knownPeers(groupId);
    return [...peers].sort();
  }

  async #rpcTo(target, groupId, type, payload, timeoutTicks) {
    if (target !== this.nodeId) return this.dispatcher.request(target, groupId, type, payload, timeoutTicks);
    const msg = { id: `${this.nodeId}:local`, from: this.nodeId, to: this.nodeId, groupId, type, payload };
    return this.handle(msg);
  }

  async handleKv(groupId, req) {
    if (!req || !KV_TYPES.has(req.type) || typeof req.key !== 'string' || !req.key) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid key-value request');
    }
    if (req.type === 'PUT' && typeof req.value !== 'string') throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'PUT needs a string value');
    const deadline = this.now() + this.options.txnWaitTimeoutTicks;
    for (;;) {
      try {
        return await this.#kvOnce(groupId, req);
      } catch (err) {
        if (err?.code !== ErrorCode.TXN_LOCKED || this.now() >= deadline || this.#stopped) throw this.#enrich(groupId, err);
      }
      await this.waitTicks(1);
    }
  }

  async #kvOnce(groupId, req) {
    const local = req.type === 'GET' && req.linearizable === false;
    const node = local ? this.getGroup(groupId) : this.#leaderNode(groupId);
    const route = { epoch: req.epoch, groupId };
    const proposalEpoch = this.getShardMap().epoch;
    this.router.route(req.key, route);
    if (req.type !== 'GET') return node.propose({ ...req, proposalEpoch });
    if (!local) {
      await node.readIndex();
      this.router.route(req.key, route);
    }
    return node.sm.get(req.key);
  }

  transferLeadership({ groupId, targetNodeId } = {}) {
    return this.getGroup(groupId).transferLeadership(targetNodeId);
  }
}
