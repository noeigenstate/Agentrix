import { ErrorCode, RaftKVError } from '../errors.js';
import { Role } from './constants.js';
import { startElection } from './election.js';
import { sendAppend } from './replication.js';

export function transferLeadership(node, targetNodeId, timeoutTicks) {
  if (!node.isLeader() || node.transfer) return Promise.reject(node.leaderError());
  if (targetNodeId === node.nodeId || !node.config.isVoter(targetNodeId)) {
    return Promise.reject(new RaftKVError(ErrorCode.INVALID_ARGUMENT, 'Expected another voter'));
  }
  return new Promise((resolve, reject) => {
    node.transfer = {
      targetNodeId, term: node.currentTerm, deadline: node.ticks + timeoutTicks,
      lastSent: null, resolve, reject,
    };
    if (node.matchIndex.get(targetNodeId) !== node.log.lastIndex()) sendAppend(node, targetNodeId);
    tickTransfer(node);
  });
}

export function tickTransfer(node) {
  const transfer = node.transfer;
  if (!transfer) return;
  const { targetNodeId, term, deadline } = transfer;
  if (node.ticks >= deadline) {
    node.transfer = null;
    transfer.reject(new RaftKVError(ErrorCode.TIMEOUT, 'Leadership transfer timed out'));
    return;
  }
  // A vote for the target alone is not proof that it won the election.
  if (node.currentTerm !== term || !node.isLeader()) {
    if (node.leaderId === null) return;
    node.transfer = null;
    if (node.leaderId === targetNodeId && node.currentTerm > term) {
      transfer.resolve({ groupId: node.groupId, leaderId: targetNodeId });
    } else {
      transfer.reject(node.leaderError());
    }
    return;
  }
  if (node.matchIndex.get(targetNodeId) !== node.log.lastIndex()) return;
  if (transfer.lastSent !== null && node.ticks - transfer.lastSent < node.options.heartbeatInterval) return;
  transfer.lastSent = node.ticks;
  node.emit(targetNodeId, 'TimeoutNowReq', { term, leaderId: node.nodeId });
}

export function handleTimeoutNow(node, msg) {
  const { term, leaderId } = msg.payload;
  if (term !== node.currentTerm || leaderId !== node.leaderId || msg.from !== leaderId) return;
  if (node.role === Role.FOLLOWER && node.config.isVoter(node.nodeId)) startElection(node, true);
}
