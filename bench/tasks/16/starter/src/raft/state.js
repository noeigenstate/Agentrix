import { ErrorCode, RaftKVError } from '../errors.js';
import { HardStateStore } from '../storage/hard-state.js';
import { SnapshotStore } from '../storage/snapshot-store.js';
import { Wal } from '../storage/wal.js';
import { decodeJson } from '../util/encoding.js';
import { ClusterConfig } from './config.js';
import { DEFAULTS, Role } from './constants.js';
import { RaftLog } from './log.js';

function settings(options) {
  const result = { ...DEFAULTS };
  for (const key of Object.keys(result)) {
    if (options[key] !== undefined) result[key] = options[key];
    const value = result[key];
    const valid = key === 'preVote' ? typeof value === 'boolean' : Number.isSafeInteger(value) && value >= 0;
    if (!valid) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid setting ' + key);
  }
  const { heartbeatInterval, electionTimeoutMin, electionTimeoutMax, snapshotChunkBytes } = result;
  if (!heartbeatInterval || heartbeatInterval >= electionTimeoutMin || electionTimeoutMin > electionTimeoutMax || snapshotChunkBytes < 256) {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid Raft settings');
  }
  return result;
}

export function resetElection(node) {
  const { electionTimeoutMin, electionTimeoutMax } = node.options;
  node.electionElapsed = 0;
  node.electionTimeout = node.prng.nextInt(electionTimeoutMin, electionTimeoutMax + 1);
}

export function restoreImage(node, { meta, data }) {
  const config = new ClusterConfig(meta.config);
  node.sm.restore(decodeJson(data));
  if (meta.dedupSnapshot) node.sm.dedup?.restore(meta.dedupSnapshot);
  node.appliedConfig = config;
  node.commitIndex = node.lastApplied = meta.lastIncludedIndex;
}

export function createRaftState({ nodeId, groupId, voters, learners, disk, prng, send, sm, options = {} }) {
  if (!nodeId || !groupId || typeof nodeId !== 'string' || typeof groupId !== 'string' || typeof send !== 'function') {
    throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid Raft node');
  }
  const hardState = new HardStateStore(disk);
  const snapshotStore = new SnapshotStore(disk);
  const image = snapshotStore.loadLatest();
  const log = new RaftLog({
    wal: new Wal(disk),
    snapshotIndex: image?.meta.lastIncludedIndex,
    snapshotTerm: image?.meta.lastIncludedTerm,
  });
  const { currentTerm, votedFor, commitIndex = 0 } = hardState.load();
  if (!Number.isSafeInteger(commitIndex) || commitIndex < 0) throw new RaftKVError(ErrorCode.IO_ERROR, 'Invalid commit index');
  const node = {
    nodeId, groupId, disk, prng, send, sm, options: settings(options),
    log, snapshotStore, hardState, currentTerm, votedFor, role: Role.FOLLOWER, leaderId: null,
    commitIndex: 0, lastApplied: 0, pendingConfigIndex: 0, ticks: 0, heartbeatElapsed: 0, stopped: false,
    matchIndex: new Map(), nextIndex: new Map(), votes: new Set(), voteRequests: new Map(),
    proposals: new Map(), reads: new Map(), outgoingSnapshots: new Map(), incomingSnapshots: new Map(), transfer: null,
  };
  if (image) restoreImage(node, image);
  else node.appliedConfig = new ClusterConfig({ voters, learners });
  node.commitIndex = Math.min(log.lastIndex(), Math.max(node.commitIndex, commitIndex));
  applyCommitted(node);
  refreshConfig(node);
  resetElection(node);
  return node;
}

export function persistState(node, { sync = true } = {}) {
  const { currentTerm, votedFor, commitIndex } = node;
  node.hardState.save({ currentTerm, votedFor, commitIndex }, { sync });
}

// Voting follows the latest log configuration. Snapshots only contain applied changes.
export function refreshConfig(node) {
  node.config = node.appliedConfig;
  node.pendingConfigIndex = 0;
  for (const entry of node.log.slice(node.lastApplied + 1)) {
    if (entry.type !== 'CONFIG') continue;
    if (!node.pendingConfigIndex) node.config = new ClusterConfig(node.appliedConfig);
    node.config.apply(entry.command);
    node.pendingConfigIndex = entry.index;
  }
}

export function applyCommitted(node) {
  while (node.lastApplied < node.commitIndex) {
    const { index, term, type, command } = node.log.entryAt(node.lastApplied + 1);
    const proposal = node.proposals.get(index);
    let result, failure;
    if (type === 'CONFIG') {
      const config = node.appliedConfig;
      config.apply(command);
      if (node.pendingConfigIndex === index) {
        node.pendingConfigIndex = 0;
        node.config = config;
      }
      result = { groupId: node.groupId, voters: [...config.voters], learners: [...config.learners] };
    } else if (type === 'COMMAND') {
      try {
        result = node.sm.apply(command, index, term);
      } catch (error) {
        if (!(error instanceof RaftKVError)) throw error;
        failure = error;
      }
    }
    node.lastApplied = index;
    node.proposals.delete(index);
    if (failure) proposal?.reject(failure);
    else proposal?.resolve(result);
  }
}
