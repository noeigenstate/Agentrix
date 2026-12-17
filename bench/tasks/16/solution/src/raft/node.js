import { ErrorCode, RaftKVError } from '../errors.js';
import { decodeJson, encodeJson } from '../util/encoding.js';
import { ClusterConfig } from './config.js';
import { Role } from './constants.js';
import { handleVote, tickElection } from './election.js';
import { readIndex, tickReads } from './read-index.js';
import { advanceCommitIndex, broadcastAppend, handleAppendEntries, handleAppendResponse } from './replication.js';
import { handleInstallSnapshot, handleSnapshotResponse, takeSnapshot } from './snapshot.js';
import { createRaftState } from './state.js';
import { handleTimeoutNow, tickTransfer, transferLeadership } from './transfer.js';

const handlers = {
  PreVoteReq: handleVote,
  PreVoteResp: handleVote,
  RequestVoteReq: handleVote,
  RequestVoteResp: handleVote,
  AppendEntriesReq: handleAppendEntries,
  AppendEntriesResp: handleAppendResponse,
  InstallSnapshotReq: handleInstallSnapshot,
  InstallSnapshotResp: handleSnapshotResponse,
  TimeoutNowReq: handleTimeoutNow,
};

function checkTimeout(ticks) {
  if (!Number.isSafeInteger(ticks) || ticks < 0) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid timeout');
  if (!ticks) throw new RaftKVError(ErrorCode.TIMEOUT, 'Request expired');
}

export class RaftNode {
  #sequence = 0;

  constructor({ nodeId, groupId, voters, learners = [], disk, prng, send, sm, ...options }) {
    Object.assign(this, createRaftState({ nodeId, groupId, voters, learners, disk, prng, send, sm, options }));
  }

  newId() {
    return JSON.stringify([this.nodeId, this.groupId, this.currentTerm, ++this.#sequence]);
  }

  emit(to, type, payload, id = this.newId()) {
    if (!this.stopped) this.send({ id, from: this.nodeId, to, groupId: this.groupId, type, payload });
  }

  tick() {
    if (this.stopped) return;
    this.ticks++;
    tickElection(this);
    for (const [index, proposal] of this.proposals) {
      if (this.ticks < proposal.deadline) continue;
      this.proposals.delete(index);
      proposal.reject(new RaftKVError(ErrorCode.TIMEOUT, 'Proposal timed out'));
    }
    tickReads(this);
    tickTransfer(this);
  }

  step(msg) {
    if (this.stopped || msg.to !== this.nodeId || msg.groupId !== this.groupId || !Object.hasOwn(handlers, msg.type)) return;
    if (!Number.isSafeInteger(msg.payload?.term) || msg.payload.term < 0) return;
    handlers[msg.type](this, msg);
    tickTransfer(this);
  }

  leaderError() {
    const { groupId, leaderId, currentTerm: term } = this;
    const leaderAddr = leaderId === null ? null : this.config.addresses[leaderId]?.httpAddr ?? null;
    return new RaftKVError(ErrorCode.NOT_LEADER, 'Request requires the leader', { groupId, leaderId, leaderAddr, term });
  }

  rejectPending() {
    const error = this.leaderError();
    for (const pending of [this.proposals, this.reads]) {
      for (const request of pending.values()) request.reject(error);
      pending.clear();
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.role = Role.FOLLOWER;
    this.leaderId = null;
    this.rejectPending();
    this.transfer?.reject(this.leaderError());
    this.transfer = null;
  }

  isLeader() {
    return !this.stopped && this.role === Role.LEADER;
  }

  status() {
    const { groupId, role, currentTerm: term, leaderId, commitIndex, lastApplied, config } = this;
    return {
      groupId, role, term, leaderId, commitIndex, lastApplied, lastIndex: this.log.lastIndex(),
      voters: [...config.voters], learners: [...config.learners],
    };
  }

  async propose(command, { timeoutTicks = this.options.requestTimeoutTicks } = {}) {
    if (!this.isLeader() || this.transfer) throw this.leaderError();
    if (typeof command?.type !== 'string' || !command.type) throw new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Invalid command');
    return this.#append('COMMAND', command, timeoutTicks);
  }

  async proposeConfig(change) {
    if (!this.isLeader() || this.transfer) throw this.leaderError();
    if (this.pendingConfigIndex > this.commitIndex || !this.commitIndex || this.log.termAt(this.commitIndex) !== this.currentTerm) {
      throw new RaftKVError(ErrorCode.CONFIG_CHANGE_IN_PROGRESS, 'Configuration change is not ready', {
        groupId: this.groupId, pendingIndex: this.pendingConfigIndex,
      });
    }
    const config = new ClusterConfig(this.config);
    config.apply(change);
    if (change.type === 'PROMOTE_VOTER') {
      const matchIndex = this.matchIndex.get(change.nodeId) ?? 0;
      if (this.commitIndex - matchIndex > this.options.learnerCatchupThreshold) {
        throw new RaftKVError(ErrorCode.LEARNER_NOT_CAUGHT_UP, 'Learner is behind', {
          groupId: this.groupId, nodeId: change.nodeId, matchIndex, targetIndex: this.commitIndex,
        });
      }
    }
    return this.#append('CONFIG', change, this.options.requestTimeoutTicks, config);
  }

  #append(type, command, timeoutTicks, config) {
    checkTimeout(timeoutTicks);
    const index = this.log.lastIndex() + 1;
    const entry = { index, term: this.currentTerm, type, command: decodeJson(encodeJson(command)) };
    this.log.append([entry], { sync: true });
    this.matchIndex.set(this.nodeId, index);
    this.nextIndex.set(this.nodeId, index + 1);
    if (config) {
      this.config = config;
      this.pendingConfigIndex = index;
      if (command.type === 'ADD_LEARNER') {
        this.matchIndex.set(command.nodeId, 0);
        this.nextIndex.set(command.nodeId, 1);
        this.outgoingSnapshots.delete(command.nodeId);
      }
    }
    return new Promise((resolve, reject) => {
      this.proposals.set(index, { resolve, reject, deadline: this.ticks + timeoutTicks });
      advanceCommitIndex(this);
      broadcastAppend(this);
    });
  }

  async readIndex({ timeoutTicks = this.options.requestTimeoutTicks } = {}) {
    checkTimeout(timeoutTicks);
    return readIndex(this, timeoutTicks);
  }

  takeSnapshot() {
    return takeSnapshot(this);
  }

  async transferLeadership(targetNodeId, { timeoutTicks = this.options.transferTimeoutTicks } = {}) {
    checkTimeout(timeoutTicks);
    return transferLeadership(this, targetNodeId, timeoutTicks);
  }
}
