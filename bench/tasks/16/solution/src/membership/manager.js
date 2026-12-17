import { ErrorCode, RaftKVError } from '../errors.js';
import { LearnerSync } from './learner-sync.js';

function validAddress(addr) {
  if (addr === undefined) return true;
  const match = typeof addr === 'string' && /^(?:[^:\s]+|\[[^\]]+\]):(\d+)$/.exec(addr);
  return match && Number(match[1]) <= 65535;
}

export class MembershipManager {
  constructor({ host }) {
    this.host = host;
    this.sync = new LearnerSync({ host });
  }

  #leader(groupId, nodeId) {
    if (typeof groupId !== 'string' || !groupId || typeof nodeId !== 'string' || !nodeId) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected group and node IDs');
    }
    const node = this.host.getGroup(groupId);
    if (!node.isLeader()) throw this.host.leaderError(groupId);
    const pendingIndex = node.pendingConfigIndex > node.commitIndex ? node.pendingConfigIndex : 0;
    if (pendingIndex || !node.commitIndex || node.log.termAt(node.commitIndex) !== node.currentTerm) {
      throw new RaftKVError(ErrorCode.CONFIG_CHANGE_IN_PROGRESS, 'Group is not ready for a configuration change', { groupId, pendingIndex });
    }
    return node;
  }

  async addNode({ groupId, nodeId, addr, httpAddr, asLearner = false } = {}) {
    const node = this.#leader(groupId, nodeId);
    if (node.config.isVoter(nodeId) || node.config.isLearner(nodeId)) {
      throw new RaftKVError(ErrorCode.ALREADY_EXISTS, 'Node is already a member');
    }
    if (typeof asLearner !== 'boolean' || !validAddress(addr) || !validAddress(httpAddr)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid membership options');
    }
    const change = { type: 'ADD_LEARNER', nodeId, autoPromote: !asLearner };
    if (addr !== undefined) change.addr = addr;
    if (httpAddr !== undefined) change.httpAddr = httpAddr;
    const result = await node.proposeConfig(change);
    if (asLearner) return result;

    // The voting set can already include an uncommitted promotion.
    while (node.isLeader()) {
      if (node.pendingConfigIndex <= node.commitIndex) {
        if (node.config.isVoter(nodeId)) {
          return { groupId, voters: [...node.config.voters], learners: [...node.config.learners] };
        }
        if (!node.config.isLearner(nodeId)) throw new RaftKVError(ErrorCode.NOT_FOUND, 'Learner was removed');
      }
      await this.host.waitTicks();
    }
    throw this.host.leaderError(groupId);
  }

  async promoteLearner({ groupId, nodeId } = {}) {
    const node = this.#leader(groupId, nodeId);
    if (node.config.isVoter(nodeId)) throw new RaftKVError(ErrorCode.ALREADY_EXISTS, 'Node is already a voter');
    if (!node.config.isLearner(nodeId)) throw new RaftKVError(ErrorCode.NOT_FOUND, 'Unknown learner');
    if (!this.sync.caughtUp(node, nodeId)) {
      throw new RaftKVError(ErrorCode.LEARNER_NOT_CAUGHT_UP, 'Learner is behind the leader', {
        groupId, nodeId, matchIndex: node.matchIndex.get(nodeId) ?? 0, targetIndex: node.commitIndex
      });
    }
    return node.proposeConfig({ type: 'PROMOTE_VOTER', nodeId });
  }

  async removeNode({ groupId, nodeId } = {}) {
    const node = this.#leader(groupId, nodeId);
    const voter = node.config.isVoter(nodeId);
    if (!voter && !node.config.isLearner(nodeId)) {
      throw new RaftKVError(ErrorCode.NOT_FOUND, 'Unknown member');
    }
    if (voter && node.config.voters.length === 1) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Cannot remove the last voter');
    }
    return node.proposeConfig({ type: 'REMOVE_NODE', nodeId });
  }

  tick() {
    for (const node of this.host.groups.values()) this.sync.tick(node);
  }
}
