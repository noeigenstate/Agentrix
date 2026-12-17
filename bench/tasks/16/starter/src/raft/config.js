import { ErrorCode, RaftKVError } from '../errors.js';

function validId(id) {
  return typeof id === 'string' && id.length > 0;
}

export class ClusterConfig {
  constructor({ voters, learners = [], addresses = {}, autoPromote = [] }) {
    if (!Array.isArray(voters) || !voters.length || !Array.isArray(learners) || !Array.isArray(autoPromote)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid membership');
    }
    const members = [...voters, ...learners];
    if (!members.every(validId) || new Set(members).size !== members.length || !autoPromote.every(id => learners.includes(id))) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid member IDs');
    }
    this.voters = [...voters];
    this.learners = [...learners];
    this.addresses = structuredClone(addresses);
    this.autoPromote = [...autoPromote];
  }

  isVoter(id) {
    return this.voters.includes(id);
  }

  isLearner(id) {
    return this.learners.includes(id);
  }

  members() {
    return [...this.voters, ...this.learners];
  }

  quorum() {
    return Math.floor(this.voters.length / 2) + 1;
  }

  hasQuorum(ids) {
    let count = 0;
    for (const id of new Set(ids)) {
      if (this.isVoter(id) || this.isLearner(id)) count++;
    }
    return count >= this.quorum();
  }

  apply(change) {
    const { type, nodeId, addr, httpAddr, autoPromote } = change ?? {};
    if (!validId(nodeId) || !['ADD_LEARNER', 'PROMOTE_VOTER', 'REMOVE_NODE'].includes(type)) {
      throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid configuration change');
    }
    const known = this.isVoter(nodeId) || this.isLearner(nodeId);
    if (type === 'ADD_LEARNER') {
      if (known) throw new RaftKVError(ErrorCode.ALREADY_EXISTS, 'Member already exists');
      if ((addr !== undefined && !validId(addr)) || (httpAddr !== undefined && !validId(httpAddr))
        || (autoPromote !== undefined && typeof autoPromote !== 'boolean')) {
        throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid learner options');
      }
      this.learners.push(nodeId);
      if (addr !== undefined) this.addresses = { ...this.addresses, [nodeId]: httpAddr === undefined ? { addr } : { addr, httpAddr } };
      if (autoPromote) this.autoPromote.push(nodeId);
      return;
    }
    if (!known) throw new RaftKVError(ErrorCode.NOT_FOUND, 'Unknown member');
    if (type === 'PROMOTE_VOTER') {
      if (this.isVoter(nodeId)) throw new RaftKVError(ErrorCode.ALREADY_EXISTS, 'Member already votes');
      this.voters.push(nodeId);
    } else {
      if (this.isVoter(nodeId) && this.voters.length === 1) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Cannot remove last voter');
      this.voters = this.voters.filter(id => id !== nodeId);
      delete this.addresses[nodeId];
    }
    this.learners = this.learners.filter(id => id !== nodeId);
    this.autoPromote = this.autoPromote.filter(id => id !== nodeId);
  }

  toJSON() {
    const { voters, learners, addresses, autoPromote } = this;
    return structuredClone({ voters, learners, addresses, autoPromote });
  }
}
