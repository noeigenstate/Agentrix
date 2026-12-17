import { Role } from './constants.js';
import { advanceCommitIndex, broadcastAppend } from './replication.js';
import { persistState, resetElection } from './state.js';

export function tickElection(node) {
  if (node.isLeader()) {
    if (++node.heartbeatElapsed >= node.options.heartbeatInterval) {
      node.heartbeatElapsed = 0;
      broadcastAppend(node);
    }
  } else if (node.config.isVoter(node.nodeId) && ++node.electionElapsed >= node.electionTimeout) {
    startElection(node);
  }
}

export function becomeFollower(node, term, leaderId = null) {
  if (term < node.currentTerm) return;
  if (term > node.currentTerm) {
    node.currentTerm = term;
    node.votedFor = null;
    persistState(node);
  }
  const wasLeader = node.isLeader();
  node.role = Role.FOLLOWER;
  node.leaderId = leaderId;
  node.voteRequests.clear();
  node.votes.clear();
  if (leaderId !== null) resetElection(node);
  if (wasLeader) {
    node.outgoingSnapshots.clear();
    node.rejectPending();
  }
}

export function becomeLeader(node) {
  if (node.stopped || !node.config.isVoter(node.nodeId)) return;
  node.role = Role.LEADER;
  node.leaderId = node.nodeId;
  node.heartbeatElapsed = node.electionElapsed = 0;
  node.voteRequests.clear();
  node.matchIndex.clear();
  node.nextIndex.clear();
  const index = node.log.lastIndex() + 1;
  for (const peer of node.config.members()) {
    node.matchIndex.set(peer, 0);
    node.nextIndex.set(peer, index);
  }
  node.log.append([{ index, term: node.currentTerm, type: 'NOOP', command: null }], { sync: true });
  node.matchIndex.set(node.nodeId, node.log.lastIndex());
  node.nextIndex.set(node.nodeId, node.log.lastIndex() + 1);
  advanceCommitIndex(node);
  broadcastAppend(node);
}

export function startElection(node, isLeadershipTransfer = false) {
  if (node.stopped || node.isLeader() || !node.config.isVoter(node.nodeId)) return;
  campaign(node, node.options.preVote && !isLeadershipTransfer, isLeadershipTransfer);
}

function campaign(node, preliminary, transfer) {
  resetElection(node);
  node.leaderId = null;
  node.role = preliminary ? Role.PRE_CANDIDATE : Role.CANDIDATE;
  node.votes = new Set([node.nodeId]);
  node.voteRequests.clear();
  const payload = {
    term: node.currentTerm + 1, candidateId: node.nodeId,
    lastLogIndex: node.log.lastIndex(), lastLogTerm: node.log.lastTerm(),
  };
  if (!preliminary) {
    node.currentTerm = payload.term;
    node.votedFor = node.nodeId;
    persistState(node, { sync: true });
    if (transfer) payload.isLeadershipTransfer = true;
  }
  if (node.config.hasQuorum(node.votes)) {
    if (preliminary) campaign(node, false, false);
    else becomeLeader(node);
    return;
  }
  const role = node.role;
  for (const peer of node.config.voters) {
    if (node.role !== role) break;
    if (peer === node.nodeId) continue;
    const id = node.newId();
    node.voteRequests.set(peer, id);
    node.emit(peer, preliminary ? 'PreVoteReq' : 'RequestVoteReq', payload, id);
  }
}

function voteRequest(node, msg, preliminary) {
  const { term, candidateId, lastLogIndex, lastLogTerm, isLeadershipTransfer } = msg.payload;
  const lease = node.electionElapsed < node.options.electionTimeoutMin;
  const guarded = preliminary ? lease : lease && node.leaderId !== null && !isLeadershipTransfer;
  if (!preliminary && term > node.currentTerm) becomeFollower(node, term);
  const lastTerm = node.log.lastTerm();
  const fresh = lastLogTerm > lastTerm || (lastLogTerm === lastTerm && lastLogIndex >= node.log.lastIndex());
  const eligible = candidateId === msg.from && node.config.isVoter(candidateId) && node.config.isVoter(node.nodeId);
  const available = preliminary || node.votedFor === null || node.votedFor === candidateId;
  const voteGranted = eligible && term >= node.currentTerm && fresh && available && !guarded;
  if (!preliminary && voteGranted) {
    node.votedFor = candidateId;
    persistState(node, { sync: true });
    resetElection(node);
  }
  node.emit(msg.from, preliminary ? 'PreVoteResp' : 'RequestVoteResp', { term: node.currentTerm, voteGranted }, msg.id);
}

export function handleVote(node, msg) {
  const { type, payload, from, id } = msg;
  if (type === 'PreVoteReq' || type === 'RequestVoteReq') {
    voteRequest(node, msg, type === 'PreVoteReq');
    return;
  }
  if (payload.term > node.currentTerm) return becomeFollower(node, payload.term);
  const preliminary = type === 'PreVoteResp';
  if (node.role !== (preliminary ? Role.PRE_CANDIDATE : Role.CANDIDATE)) return;
  if (!preliminary && payload.term !== node.currentTerm) return;
  if (!payload.voteGranted || node.voteRequests.get(from) !== id || !node.config.isVoter(from)) return;
  node.votes.add(from);
  if (!node.config.hasQuorum(node.votes)) return;
  if (preliminary) campaign(node, false, false);
  else becomeLeader(node);
}
